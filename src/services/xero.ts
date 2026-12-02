import { randomBytes } from "node:crypto";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db, type Tx } from "@/db";
import { companies, contractLineChanges, contractLines, contracts, invoiceDrafts, opportunityLines, opportunities, user, xeroContacts, xeroInvoices, xeroPayments, type InvoiceDraftLine } from "@/db/schema";
import { audit, logActivity } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { ActionError } from "@/lib/action-result";
import { getAppSettings } from "@/lib/settings";
import { extractDomain, normalizeCompanyName } from "@/lib/utils";
import { billingPeriodFor } from "@/lib/billing";
import { getXeroClient, type XeroConfig, type XeroCredentials } from "@/connectors/xero";
import { buildAuthorizeUrl, exchangeCode, listTenants, xeroAppConfig, xeroDate, xeroDateOnly } from "@/connectors/xero/live";
import type { XeroContactRaw, XeroInvoiceRaw, XeroItemRaw, XeroPaymentRaw, XeroRepeatingInvoiceRaw } from "@/connectors/xero/types";
import { buildLinesForItems, contractWithLines, draftLineEntries, itemsSpan, planManualItems, planSpanItems, type PlannedItem, buildOneOffLines, oneOffCoveredBy, type DraftLineEntry } from "./billing-coverage";
import { createLink, getConnection, getCredentials, getLink, getLinkByExternal, listLinks, markEventProcessed, raiseConflict, recordInboundEvent, runOutbound, runSync, setConnectionConfig, setCredentials, updateConnection } from "./integrations";
import { companySchema, contactSchema } from "@/lib/validation";
import { createCompany, findDuplicateCompanies } from "./companies";
import { createContact } from "./contacts";
import { createContract } from "./contracts";
import { createProduct, listProducts } from "./catalogue";
import { contractLineSchema, contractSchema, productSchema, type ContractLineInput, type ProductInput } from "@/lib/validation-sales";

// ---------------------------------------------------------------------------
// OAuth connect / tenant selection
// ---------------------------------------------------------------------------
export function xeroAppConfigured() {
  return Boolean(xeroAppConfig());
}

export async function startXeroConnect(actorUserId: string) {
  const app = xeroAppConfig();
  if (!app) throw new ActionError("XERO_CLIENT_ID and XERO_CLIENT_SECRET are not set on the server. Add them to .env and restart.");
  const state = randomBytes(24).toString("base64url");
  await setConnectionConfig("xero", { oauthState: state, oauthStateExpires: Date.now() + 10 * 60_000 }, actorUserId);
  await audit({ actorUserId, action: "integration.oauth.start", entityType: "integration", entityId: "xero" });
  return buildAuthorizeUrl(app, state);
}

/** Handles the OAuth callback: validates state, exchanges the code, stores tokens, lists tenants for explicit selection. */
export async function completeXeroConnect(code: string, state: string) {
  const app = xeroAppConfig();
  if (!app) throw new ActionError("Xero app credentials are not configured.");
  const conn = await getConnection("xero");
  const cfg = conn.config as XeroConfig;
  if (!cfg.oauthState || cfg.oauthState !== state || !cfg.oauthStateExpires || cfg.oauthStateExpires < Date.now()) throw new ActionError("The sign-in link has expired or was tampered with. Start again from the Integrations page.");
  const tokens = await exchangeCode(app, code);
  const tenants = await listTenants(tokens.accessToken);
  const orgs = tenants.filter((t) => t.tenantType === "ORGANISATION").map((t) => ({ tenantId: t.tenantId, tenantName: t.tenantName }));
  if (orgs.length === 0) throw new ActionError("No Xero organisation was authorised. Reconnect and choose an organisation.");
  // Keep the previously selected tenant only if it is still authorised.
  const keep = cfg.tenantId && orgs.some((o) => o.tenantId === cfg.tenantId) ? cfg.tenantId : undefined;
  await setCredentials("xero", { ...tokens, tenantId: keep }, null, { status: keep ? "connected" : "not_configured", lastError: null, consecutiveFailures: 0, pausedUntil: null });
  await db.update(db._.fullSchema.integrationConnections).set({ config: { ...cfg, oauthState: undefined, oauthStateExpires: undefined, pendingTenants: orgs, tenantId: keep, tenantName: keep ? orgs.find((o) => o.tenantId === keep)?.tenantName : undefined } }).where(eq(db._.fullSchema.integrationConnections.provider, "xero"));
  return { tenants: orgs, selected: keep ?? null };
}

export async function selectXeroTenant(tenantId: string, actorUserId: string) {
  const conn = await getConnection("xero");
  const cfg = conn.config as XeroConfig;
  const tenant = cfg.pendingTenants?.find((t) => t.tenantId === tenantId);
  if (!tenant) throw new ActionError("That organisation is not in the list returned by Xero. Reconnect first.");
  const creds = await getCredentials<XeroCredentials>("xero");
  if (!creds?.refreshToken) throw new ActionError("Connect to Xero first.");
  await setCredentials("xero", { ...creds, tenantId }, actorUserId, { status: "connected" });
  await setConnectionConfig("xero", { tenantId, tenantName: tenant.tenantName }, actorUserId);
  const resolved = await getXeroClient();
  const test = await resolved!.client.testConnection();
  if (!test.ok) throw new ActionError(`Connected, but the organisation could not be read: ${test.error}`);
  await updateConnection("xero", { status: "connected", externalAccountName: test.organisationName, externalAccountId: test.organisationId, lastTestedAt: new Date(), lastError: null });
  await audit({ actorUserId, action: "integration.tenant.select", entityType: "integration", entityId: "xero", details: { tenantId, tenantName: tenant.tenantName } });
  return test;
}

export async function testXero(actorUserId: string) {
  const resolved = await getXeroClient();
  if (!resolved) throw new ActionError("Xero is not configured.");
  const test = await resolved.client.testConnection();
  if (resolved.mode === "live") await updateConnection("xero", test.ok ? { status: "connected", externalAccountName: test.organisationName, externalAccountId: test.organisationId, lastTestedAt: new Date(), lastError: null } : { status: "error", lastTestedAt: new Date(), lastError: test.error });
  await audit({ actorUserId, action: "integration.test", entityType: "integration", entityId: "xero", details: { ok: test.ok, mode: resolved.mode } });
  return { ...test, mode: resolved.mode };
}

export async function xeroConnectionSummary() {
  const conn = await getConnection("xero");
  const resolved = await getXeroClient();
  const cfg = (conn.config ?? {}) as XeroConfig;
  return { ...conn, credentialsEnc: undefined, config: cfg, mode: resolved?.mode ?? null, configured: Boolean(resolved), demo: resolved?.mode === "demo", appConfigured: xeroAppConfigured(), needsTenant: Boolean(cfg.pendingTenants?.length && !cfg.tenantId) };
}

export async function xeroReferenceData() {
  const resolved = await getXeroClient();
  if (!resolved) return null;
  const [accounts, taxRates, themes] = await Promise.all([resolved.client.listAccounts(), resolved.client.listTaxRates(), resolved.client.listBrandingThemes()]);
  return { accounts: accounts.filter((a) => a.Class === "REVENUE" || a.Type === "REVENUE" || a.Type === "SALES" || a.Type === "OTHERINCOME"), taxRates: taxRates.filter((t) => t.CanApplyToRevenue !== false), themes, mode: resolved.mode };
}

// ---------------------------------------------------------------------------
// Sync: contacts, invoices, payments (incremental with If-Modified-Since)
// ---------------------------------------------------------------------------
const OVERLAP_MS = 10 * 60_000;

export async function syncXero(trigger: "schedule" | "manual" | "webhook", actorUserId?: string | null, opts?: { full?: boolean }) {
  const resolved = await getXeroClient();
  if (!resolved) return null;
  const conn = await getConnection("xero");
  const since = opts?.full || !conn.lastSuccessfulSyncAt ? undefined : new Date(conn.lastSuccessfulSyncAt.getTime() - OVERLAP_MS);
  return runSync(
    "xero",
    opts?.full ? "xero.reconcile" : "xero.sync",
    trigger,
    async ({ counters, fail }) => {
      // Contacts
      for (let page = 1; page <= 500; page++) {
        const batch = await resolved.client.listContacts({ page, ifModifiedSince: since, includeArchived: true });
        for (const c of batch) {
          try {
            counters.fetched++;
            const r = await upsertContact(c);
            if (r === "created") counters.created++;
            else if (r === "updated") counters.updated++;
            else counters.skipped++;
          } catch (err) {
            await fail(err instanceof Error ? err.message : String(err), { externalId: c.ContactID });
          }
        }
        if (batch.length < 100) break;
      }
      // Invoices (sales only)
      for (let page = 1; page <= 500; page++) {
        const batch = await resolved.client.listInvoices({ page, ifModifiedSince: since });
        for (const inv of batch) {
          if (inv.Type !== "ACCREC") continue;
          try {
            counters.fetched++;
            const r = await upsertInvoice(inv);
            if (r === "created") counters.created++;
            else if (r === "updated") counters.updated++;
            else counters.skipped++;
          } catch (err) {
            await fail(err instanceof Error ? err.message : String(err), { externalId: inv.InvoiceID });
          }
        }
        if (batch.length < 100) break;
      }
      // Payments
      for (let page = 1; page <= 500; page++) {
        const batch = await resolved.client.listPayments({ page, ifModifiedSince: since });
        for (const p of batch) {
          try {
            await upsertPayment(p);
          } catch (err) {
            await fail(err instanceof Error ? err.message : String(err), { externalId: p.PaymentID });
          }
        }
        if (batch.length < 100) break;
      }
      await detectArchivedLinks();
      return `${since ? `Changes since ${since.toISOString()}` : "Full reconciliation"}${resolved.mode === "demo" ? " (DEMO data)" : ""}`;
    },
    actorUserId,
  );
}

async function upsertContact(c: XeroContactRaw): Promise<"created" | "updated" | "unchanged"> {
  const [existing] = await db.select().from(xeroContacts).where(eq(xeroContacts.contactId, c.ContactID)).limit(1);
  const updated = xeroDate(c.UpdatedDateUTC);
  const values = {
    contactId: c.ContactID,
    name: c.Name,
    normalizedName: normalizeCompanyName(c.Name),
    firstName: c.FirstName ?? null,
    lastName: c.LastName ?? null,
    emailAddress: c.EmailAddress?.toLowerCase() ?? null,
    emailDomain: extractDomain(c.EmailAddress),
    taxNumber: c.TaxNumber ?? null,
    companyNumber: c.CompanyNumber ?? null,
    accountNumber: c.AccountNumber ?? null,
    contactStatus: c.ContactStatus ?? null,
    isCustomer: Boolean(c.IsCustomer),
    isSupplier: Boolean(c.IsSupplier),
    phones: (c.Phones ?? []).map((p) => ({ type: p.PhoneType, number: p.PhoneNumber ?? null, areaCode: p.PhoneAreaCode ?? null, countryCode: p.PhoneCountryCode ?? null })),
    addresses: (c.Addresses ?? []) as Record<string, unknown>[],
    outstanding: c.Balances?.AccountsReceivable?.Outstanding != null ? String(c.Balances.AccountsReceivable.Outstanding) : null,
    overdue: c.Balances?.AccountsReceivable?.Overdue != null ? String(c.Balances.AccountsReceivable.Overdue) : null,
    updatedDateUtc: updated,
    raw: c as Record<string, unknown>,
    fetchedAt: new Date(),
    updatedAt: new Date(),
  };
  if (!existing) {
    await db.insert(xeroContacts).values(values);
    return "created";
  }
  const changed = existing.updatedDateUtc?.getTime() !== updated?.getTime() || existing.outstanding !== values.outstanding || existing.overdue !== values.overdue;
  await db.update(xeroContacts).set(changed ? values : { fetchedAt: new Date() }).where(eq(xeroContacts.id, existing.id));
  return changed ? "updated" : "unchanged";
}

export async function upsertInvoice(inv: XeroInvoiceRaw): Promise<"created" | "updated" | "unchanged"> {
  const [existing] = await db.select().from(xeroInvoices).where(eq(xeroInvoices.invoiceId, inv.InvoiceID)).limit(1);
  const contactId = inv.Contact?.ContactID ?? null;
  const link = contactId ? await getLinkByExternal("xero", "company", contactId) : null;
  const updated = xeroDate(inv.UpdatedDateUTC);
  const values = {
    invoiceId: inv.InvoiceID,
    invoiceNumber: inv.InvoiceNumber ?? null,
    reference: inv.Reference ?? null,
    type: inv.Type,
    status: inv.Status,
    contactId,
    companyId: link?.localId ?? existing?.companyId ?? null,
    date: xeroDateOnly(inv.Date, inv.DateString),
    dueDate: xeroDateOnly(inv.DueDate, inv.DueDateString),
    currencyCode: inv.CurrencyCode ?? null,
    subTotal: num(inv.SubTotal),
    totalTax: num(inv.TotalTax),
    total: num(inv.Total),
    amountDue: num(inv.AmountDue),
    amountPaid: num(inv.AmountPaid),
    amountCredited: num(inv.AmountCredited),
    fullyPaidOnDate: xeroDateOnly(inv.FullyPaidOnDate),
    sentToContact: inv.SentToContact ?? null,
    lineItems: (inv.LineItems ?? []) as Record<string, unknown>[],
    updatedDateUtc: updated,
    raw: inv as Record<string, unknown>,
    fetchedAt: new Date(),
    updatedAt: new Date(),
  };
  if (!existing) {
    await db.insert(xeroInvoices).values(values);
    if (values.companyId) await logActivity({ type: "invoice", companyId: values.companyId, entityType: "xero_invoice", entityId: inv.InvoiceID, title: `Invoice ${inv.InvoiceNumber ?? inv.InvoiceID} ${inv.Status.toLowerCase()} in Xero (${fmt(values.total, values.currencyCode)})`, source: "xero" });
    await linkDraftIfMatching(inv);
    return "created";
  }
  // Postgres returns numeric columns as "0.00" while Xero gives 0: compare as numbers, never as strings.
  const paidBefore = Number(existing.amountPaid ?? 0);
  const paidNow = Number(values.amountPaid ?? 0);
  const paidChanged = Math.abs(paidNow - paidBefore) >= 0.005;
  const changed = existing.updatedDateUtc?.getTime() !== updated?.getTime() || existing.status !== inv.Status || Number(existing.amountDue ?? 0) !== Number(values.amountDue ?? 0) || paidChanged || existing.companyId !== values.companyId;
  await db.update(xeroInvoices).set(changed ? values : { fetchedAt: new Date() }).where(eq(xeroInvoices.id, existing.id));
  if (existing.status !== inv.Status || paidChanged) {
    const evId = await recordInboundEvent("xero", `invoice:${inv.InvoiceID}:${inv.Status}:${paidNow.toFixed(2)}`, `invoice.${inv.Status.toLowerCase()}`, { from: existing.status, to: inv.Status, paidBefore, paidNow }, inv.InvoiceID);
    if (evId) {
      if (values.companyId) {
        const delta = round(paidNow - paidBefore);
        const title =
          inv.Status === "PAID"
            ? `Invoice ${inv.InvoiceNumber} paid in full (${fmt(values.total, values.currencyCode)})`
            : existing.status !== inv.Status
              ? `Invoice ${inv.InvoiceNumber} ${inv.Status.toLowerCase()}`
              : delta > 0
                ? `Payment of ${fmt(delta, values.currencyCode)} received on invoice ${inv.InvoiceNumber} (${fmt(paidNow, values.currencyCode)} of ${fmt(values.total, values.currencyCode)} paid)`
                : `Payment of ${fmt(-delta, values.currencyCode)} removed from invoice ${inv.InvoiceNumber} (${fmt(paidNow, values.currencyCode)} of ${fmt(values.total, values.currencyCode)} paid)`;
        await logActivity({ type: "invoice", companyId: values.companyId, entityType: "xero_invoice", entityId: inv.InvoiceID, title, source: "xero" });
      }
      await markEventProcessed(evId);
    }
  }
  return changed ? "updated" : "unchanged";
}

async function upsertPayment(p: XeroPaymentRaw) {
  await db
    .insert(xeroPayments)
    .values({ paymentId: p.PaymentID, invoiceId: p.Invoice?.InvoiceID ?? null, date: xeroDateOnly(p.Date), amount: num(p.Amount), reference: p.Reference ?? null, status: p.Status ?? null, paymentType: p.PaymentType ?? null, isReconciled: p.IsReconciled ?? null, updatedDateUtc: xeroDate(p.UpdatedDateUTC), raw: p as Record<string, unknown>, fetchedAt: new Date() })
    .onConflictDoUpdate({ target: xeroPayments.paymentId, set: { amount: num(p.Amount), status: p.Status ?? null, isReconciled: p.IsReconciled ?? null, updatedDateUtc: xeroDate(p.UpdatedDateUTC), raw: p as Record<string, unknown>, fetchedAt: new Date() } });
}

/** A draft we created may have been created but the response lost: match by Reference. */
async function linkDraftIfMatching(inv: XeroInvoiceRaw) {
  if (!inv.Reference?.startsWith("CRM-")) return;
  await db.update(invoiceDrafts).set({ xeroInvoiceId: inv.InvoiceID, xeroInvoiceNumber: inv.InvoiceNumber ?? null, status: "created", createdInXeroAt: new Date(), updatedAt: new Date() }).where(and(eq(invoiceDrafts.reference, inv.Reference), isNull(invoiceDrafts.xeroInvoiceId)));
}

/** Policy for archived/deleted contacts: keep the link, mark it, raise a review item. */
async function detectArchivedLinks() {
  const links = await listLinks("xero", "company");
  for (const l of links) {
    const [c] = await db.select({ status: xeroContacts.contactStatus, name: xeroContacts.name }).from(xeroContacts).where(eq(xeroContacts.contactId, l.externalId)).limit(1);
    const archived = c?.status === "ARCHIVED" || c?.status === "GDPRREQUEST";
    if (archived && l.externalStatus === "active") {
      await db.update(db._.fullSchema.externalLinks).set({ externalStatus: "archived", updatedAt: new Date() }).where(eq(db._.fullSchema.externalLinks.id, l.id));
      await raiseConflict({ provider: "xero", entityType: "company", localId: l.localId, externalId: l.externalId, kind: "external_deleted", message: `Xero contact "${c?.name ?? l.externalId}" was archived in Xero but is still linked to a CRM company. Decide whether to unlink or re-map.` });
    } else if (!archived && l.externalStatus === "archived" && c) {
      await db.update(db._.fullSchema.externalLinks).set({ externalStatus: "active", updatedAt: new Date() }).where(eq(db._.fullSchema.externalLinks.id, l.id));
    }
  }
}

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------
export type XeroWebhookEvent = { resourceUrl?: string; resourceId: string; eventDateUtc: string; eventType: string; eventCategory: string; tenantId: string; tenantType?: string };

/** Records webhook events (idempotent) for the worker to process. Must be fast: no API calls here. */
export async function recordXeroWebhookEvents(events: XeroWebhookEvent[]) {
  let recorded = 0;
  for (const e of events) {
    const id = await recordInboundEvent("xero", `${e.eventCategory}:${e.resourceId}:${e.eventDateUtc}:${e.eventType}`, `${e.eventCategory}.${e.eventType}`.toLowerCase(), e as unknown as Record<string, unknown>, e.resourceId);
    if (id) recorded++;
  }
  const conn = await getConnection("xero");
  const cfg = conn.config as XeroConfig;
  await updateConnection("xero", { config: { ...cfg, lastWebhookAt: new Date().toISOString(), webhookEvents: (cfg.webhookEvents ?? 0) + recorded } });
  return recorded;
}

/** Processes unprocessed webhook events by fetching the changed resource. */
export async function processXeroInboundEvents() {
  const resolved = await getXeroClient();
  if (!resolved) return { processed: 0 };
  const { inboundEvents } = db._.fullSchema;
  const pending = await db.select().from(inboundEvents).where(and(eq(inboundEvents.provider, "xero"), isNull(inboundEvents.processedAt), or(eq(inboundEvents.eventType, "contact.update"), eq(inboundEvents.eventType, "contact.create"), eq(inboundEvents.eventType, "invoice.update"), eq(inboundEvents.eventType, "invoice.create")))).orderBy(inboundEvents.receivedAt).limit(200);
  if (!pending.length) return { processed: 0 };
  let processed = 0;
  await runSync("xero", "xero.webhook", "webhook", async ({ counters, fail }) => {
    for (const ev of pending) {
      try {
        counters.fetched++;
        if (ev.eventType.startsWith("contact") && ev.externalId) {
          const c = await resolved.client.getContact(ev.externalId);
          if (c) await upsertContact(c);
        } else if (ev.externalId) {
          const inv = await resolved.client.getInvoice(ev.externalId);
          if (inv && inv.Type === "ACCREC") await upsertInvoice(inv);
        }
        await markEventProcessed(ev.id);
        processed++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await markEventProcessed(ev.id, msg);
        await fail(msg, { externalId: ev.externalId ?? undefined });
      }
    }
    return `${processed} webhook events applied`;
  });
  return { processed };
}

// ---------------------------------------------------------------------------
// Mapping: CRM companies ↔ Xero contacts
// ---------------------------------------------------------------------------
export type XeroMatch = { contactId: string; name: string; emailAddress: string | null; reason: "linked" | "company_number" | "tax_number" | "domain" | "exact_name" | "similar_name"; confidence: "linked" | "high" | "medium" | "low" };

/**
 * Contacts the CRM may treat as customers. Xero sets IsCustomer only once a
 * contact has had a sales invoice, so a customer added in Xero last week
 * (or one only ever invoiced elsewhere) carries neither flag. Everything
 * active that is not supplier-only counts; suppliers are never imported.
 */
const customerCandidate = and(eq(xeroContacts.contactStatus, "ACTIVE"), or(eq(xeroContacts.isCustomer, true), eq(xeroContacts.isSupplier, false)));

export async function suggestXeroContacts(company: { id: string; name: string; companyNumber: string | null; vatNumber: string | null; domain: string | null; email: string | null }): Promise<XeroMatch[]> {
  const out = new Map<string, XeroMatch>();
  const add = (rows: { contactId: string; name: string; emailAddress: string | null }[], reason: XeroMatch["reason"], confidence: XeroMatch["confidence"]) => {
    for (const r of rows) if (!out.has(r.contactId)) out.set(r.contactId, { ...r, reason, confidence });
  };
  const sel = { contactId: xeroContacts.contactId, name: xeroContacts.name, emailAddress: xeroContacts.emailAddress };
  const active = eq(xeroContacts.contactStatus, "ACTIVE");
  const link = await getLink("xero", "company", company.id);
  if (link) add(await db.select(sel).from(xeroContacts).where(eq(xeroContacts.contactId, link.externalId)), "linked", "linked");
  if (company.companyNumber) add(await db.select(sel).from(xeroContacts).where(and(active, eq(xeroContacts.companyNumber, company.companyNumber))), "company_number", "high");
  if (company.vatNumber) add(await db.select(sel).from(xeroContacts).where(and(active, sql`replace(upper(${xeroContacts.taxNumber}), ' ', '') = ${company.vatNumber.replace(/\s/g, "").toUpperCase()}`)), "tax_number", "high");
  const domain = company.domain ?? extractDomain(company.email);
  if (domain) add(await db.select(sel).from(xeroContacts).where(and(active, eq(xeroContacts.emailDomain, domain))), "domain", "high");
  const norm = normalizeCompanyName(company.name);
  if (norm) {
    add(await db.select(sel).from(xeroContacts).where(and(active, eq(xeroContacts.normalizedName, norm))), "exact_name", "medium");
    add(await db.select(sel).from(xeroContacts).where(and(active, sql`similarity(${xeroContacts.normalizedName}, ${norm}) > 0.5`)).limit(5), "similar_name", "low");
  }
  return [...out.values()];
}

export async function mappingOverview() {
  const rows = await db.select({ id: companies.id, name: companies.name, status: companies.status, companyNumber: companies.companyNumber, vatNumber: companies.vatNumber, domain: companies.domain, email: companies.email }).from(companies).where(and(isNull(companies.archivedAt), inArray(companies.status, ["customer", "prospect"]))).orderBy(sql`case when ${companies.status} = 'customer' then 0 else 1 end`, companies.name);
  const links = await listLinks("xero", "company");
  const byLocal = new Map(links.map((l) => [l.localId, l]));
  const linkedExternal = new Set(links.map((l) => l.externalId));
  const out = [];
  for (const c of rows) {
    const link = byLocal.get(c.id) ?? null;
    const suggestions = link ? [] : (await suggestXeroContacts(c)).filter((s) => !linkedExternal.has(s.contactId));
    out.push({ ...c, link, suggestions });
  }
  const [{ total }] = await db.select({ total: sql<number>`count(*)`.mapWith(Number) }).from(xeroContacts).where(customerCandidate);
  return { companies: out, xeroCustomerCount: total, linkedCount: links.length };
}

export async function searchXeroContacts(q: string) {
  const term = `%${q}%`;
  return db.select({ contactId: xeroContacts.contactId, name: xeroContacts.name, emailAddress: xeroContacts.emailAddress, contactStatus: xeroContacts.contactStatus }).from(xeroContacts).where(or(sql`${xeroContacts.name} ilike ${term}`, sql`${xeroContacts.emailAddress} ilike ${term}`)).orderBy(xeroContacts.name).limit(20);
}

export async function linkCompanyToXeroContact(companyId: string, contactId: string, actorUserId: string) {
  const [c] = await db.select({ name: xeroContacts.name }).from(xeroContacts).where(eq(xeroContacts.contactId, contactId)).limit(1);
  if (!c) throw new ActionError("That Xero contact is not in the mirror. Run a sync first.");
  await createLink({ provider: "xero", entityType: "company", localId: companyId, externalId: contactId, externalName: c.name, source: "manual" }, actorUserId);
  // Attach already-mirrored invoices for this contact.
  await db.update(xeroInvoices).set({ companyId }).where(and(eq(xeroInvoices.contactId, contactId), isNull(xeroInvoices.companyId)));
  await logActivity({ type: "sync", companyId, title: `Linked to Xero contact "${c.name}"`, actorUserId, source: "xero" });
}

/** Creates a Xero contact from CRM data (once per company) and links it. */
export async function createXeroContactForCompany(companyId: string, actorUserId: string) {
  const resolved = await getXeroClient();
  if (!resolved) throw new ActionError("Xero is not connected.");
  const [co] = await db.select().from(companies).where(eq(companies.id, companyId)).limit(1);
  if (!co) throw new ActionError("Company not found.");
  const existing = await getLink("xero", "company", companyId);
  if (existing) return existing.externalId;
  const dupes = (await suggestXeroContacts({ id: co.id, name: co.name, companyNumber: co.companyNumber, vatNumber: co.vatNumber, domain: co.domain, email: co.email })).filter((s) => s.confidence === "high" || s.confidence === "medium");
  if (dupes.length) throw new ActionError(`Xero already has a contact that looks like this company (${dupes[0].name}). Link it instead of creating a duplicate.`);
  const { result } = await runOutbound("xero", `xero:contact:${companyId}`, "contact.create", actorUserId, {
    requestSummary: { name: co.name },
    perform: async () => {
      const created = await resolved.client.createContact({ name: co.name, emailAddress: co.email, taxNumber: co.vatNumber, companyNumber: co.companyNumber, phone: co.phone, address: co.addressLine1 ? { AddressType: "POBOX", AddressLine1: co.addressLine1, AddressLine2: co.addressLine2 ?? undefined, City: co.city ?? undefined, Region: co.region ?? undefined, PostalCode: co.postcode ?? undefined, Country: co.country ?? undefined } : null }, `xero:contact:${companyId}`);
      return { externalId: created.ContactID, summary: { name: created.Name } };
    },
    reconcile: async () => {
      const hits = await resolved.client.listContacts({ page: 1, searchTerm: co.name });
      const hit = hits.find((h) => normalizeCompanyName(h.Name) === normalizeCompanyName(co.name));
      return hit ? { externalId: hit.ContactID, summary: { name: hit.Name, reconciled: true } } : null;
    },
  });
  const fetched = await resolved.client.getContact(result.externalId);
  if (fetched) await upsertContact(fetched);
  await createLink({ provider: "xero", entityType: "company", localId: companyId, externalId: result.externalId, externalName: co.name, source: "created_by_crm" }, actorUserId);
  await logActivity({ type: "sync", companyId, title: `Created Xero contact "${co.name}"${resolved.mode === "demo" ? " (DEMO)" : ""}`, actorUserId, source: "xero" });
  return result.externalId;
}

/**
 * Called after a company is created as, or becomes, a customer. With the
 * "auto-create contacts" setting on and Xero connected, creates the Xero
 * contact when nothing in Xero looks like this company; when something does
 * (company number, VAT number, e-mail domain or exact name) it raises a
 * review item instead so a person links the right one. Never throws: the
 * company change that triggered it has already been committed.
 */
export async function ensureXeroContactForCustomer(companyId: string, actorUserId: string | null, reason: string): Promise<{ action: "created" | "review" | "skipped" | "failed"; detail?: string }> {
  try {
    const resolved = await getXeroClient();
    if (!resolved) return { action: "skipped", detail: "Xero not connected" };
    if (String(resolved.config.autoCreateContacts) !== "true") return { action: "skipped", detail: "auto-create off" };
    const [co] = await db.select().from(companies).where(eq(companies.id, companyId)).limit(1);
    if (!co || co.archivedAt || co.status !== "customer") return { action: "skipped", detail: "not an active customer" };
    if (await getLink("xero", "company", companyId)) return { action: "skipped", detail: "already linked" };
    const matches = (await suggestXeroContacts({ id: co.id, name: co.name, companyNumber: co.companyNumber, vatNumber: co.vatNumber, domain: co.domain, email: co.email })).filter((s) => s.confidence === "high" || s.confidence === "medium");
    if (matches.length) {
      const m = matches[0];
      await raiseConflict({
        provider: "xero",
        entityType: "company",
        localId: companyId,
        externalId: m.contactId,
        kind: "ambiguous_match",
        message: `"${co.name}" became a customer (${reason}) but Xero already has "${m.name}" (matched by ${m.reason.replace("_", " ")}). Link it from the Xero page, or create a new contact there if it really is a different business. Nothing was created automatically.`,
        details: { reason, match: m },
      });
      await logActivity({ type: "sync", companyId, title: `Xero contact not created automatically: "${m.name}" looks like this company; review item raised`, actorUserId, source: "xero" });
      return { action: "review", detail: m.name };
    }
    const actor = actorUserId ?? (await db.select({ id: user.id }).from(user).where(eq(user.role, "admin")).limit(1))[0]?.id ?? null;
    if (!actor) return { action: "skipped", detail: "no actor" };
    await createXeroContactForCompany(companyId, actor);
    return { action: "created" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn({ err: msg, companyId }, "automatic Xero contact creation failed");
    await logActivity({ type: "sync", companyId, title: `Xero contact could not be created automatically: ${msg}`, actorUserId, source: "xero" }).catch(() => undefined);
    return { action: "failed", detail: msg };
  }
}

/**
 * Field ownership: Xero owns legal name, addresses, tax number, balances.
 * The CRM may push email/phone only on explicit request, and refuses when
 * Xero's copy changed after our last sync and differs (raises a conflict).
 */
export async function pushContactDetailsToXero(companyId: string, actorUserId: string) {
  const resolved = await getXeroClient();
  if (!resolved) throw new ActionError("Xero is not connected.");
  const link = await getLink("xero", "company", companyId);
  if (!link) throw new ActionError("This company is not linked to a Xero contact.");
  const [co] = await db.select().from(companies).where(eq(companies.id, companyId)).limit(1);
  const [mirror] = await db.select().from(xeroContacts).where(eq(xeroContacts.contactId, link.externalId)).limit(1);
  const live = await resolved.client.getContact(link.externalId);
  if (!live) throw new ActionError("The Xero contact no longer exists.");
  const liveUpdated = xeroDate(live.UpdatedDateUTC);
  const livePhone = live.Phones?.find((p) => p.PhoneType === "DEFAULT")?.PhoneNumber ?? null;
  const changedInXero = liveUpdated && mirror?.updatedDateUtc && liveUpdated > mirror.updatedDateUtc;
  const differs = (live.EmailAddress?.toLowerCase() ?? null) !== (co.email ?? null) || (livePhone ?? null) !== (co.phone ?? null);
  if (changedInXero && differs) {
    await raiseConflict({ provider: "xero", entityType: "company", localId: companyId, externalId: link.externalId, kind: "field_conflict", message: `Contact details for "${co.name}" were changed in Xero after the last sync (email ${live.EmailAddress ?? "—"}, phone ${livePhone ?? "—"}) and differ from the CRM (email ${co.email ?? "—"}, phone ${co.phone ?? "—"}). Decide which is right, then push again.` });
    await upsertContact(live);
    throw new ActionError("Xero has newer contact details that differ from the CRM. A review item was raised; nothing was overwritten.");
  }
  if (!differs) return { changed: false };
  await runOutbound("xero", `xero:contact-push:${companyId}:${Date.now()}`, "contact.update", actorUserId, {
    perform: async () => {
      const updated = await resolved.client.updateContact(link.externalId, { emailAddress: co.email, phone: co.phone }, `xero:contact-push:${companyId}:${Date.now()}`);
      await upsertContact(updated);
      return { externalId: updated.ContactID };
    },
  });
  await audit({ actorUserId, action: "xero.contact.push", entityType: "company", entityId: companyId, details: { email: co.email, phone: co.phone } });
  return { changed: true };
}

// ---------------------------------------------------------------------------
// Invoice drafts: prepare → approve → create in Xero (DRAFT) exactly once
// ---------------------------------------------------------------------------
/**
 * The invoice reference is the agreement's CRM reference (its name when it
 * has none) followed by the month the invoice is for, so the Xero reference
 * reads "MSA-9125 2026-11" rather than an opaque code. Several agreements on
 * one invoice are joined with " + "; a one-off from an opportunity carries its
 * title. References must stay unique (the retry after a failed approval looks
 * the Xero draft up by reference), so a second draft for the same agreement
 * and month gets " (2)", " (3)" and so on.
 */
async function uniqueReference(tx: Tx, base: string, fallbackId: string) {
  const root = (base.trim() || `CRM-${fallbackId.slice(0, 8).toUpperCase()}`).replace(/\s+/g, " ").slice(0, 200);
  const taken = new Set((await tx.select({ reference: invoiceDrafts.reference }).from(invoiceDrafts).where(or(eq(invoiceDrafts.reference, root), sql`${invoiceDrafts.reference} like ${root + " (%"}`))).map((r) => r.reference));
  if (!taken.has(root)) return root;
  for (let n = 2; n < 1000; n++) if (!taken.has(`${root} (${n})`)) return `${root} (${n})`;
  return `${root} ${fallbackId.slice(0, 8).toUpperCase()}`;
}

export type PrepareInvoiceInput = {
  companyId: string;
  contractId?: string | null;
  opportunityId?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
  description?: string | null;
  /** From the billing run: exactly these line periods. Otherwise the period above (or today's) decides. */
  items?: PlannedItem[] | null;
  /** A consolidated customer draft: these agreements and their line periods, one invoice for the customer. */
  contracts?: { contractId: string; items: PlannedItem[]; oneOffLineIds?: string[] | null }[] | null;
  /** One-off and hardware lines of the contract to invoice (each exactly once). */
  oneOffLineIds?: string[] | null;
  /** An ad hoc invoice for the customer: typed lines, no agreement or opportunity behind them. */
  adHoc?: { reference?: string | null; lines: { description: string; quantity: number; unitAmount: number; hardware?: boolean }[] } | null;
  /** The invoice date to put on the draft (and the date the due date counts from). Today when not given. */
  invoiceDate?: string | null;
};

/** Refuses one-off lines a non-cancelled draft already carries; a one-off is invoiced once. */
async function checkOneOffsFree(contractId: string, lineIds: string[], entries: DraftLineEntry[]) {
  for (const id of lineIds) {
    const e = oneOffCoveredBy(entries, id);
    if (e) {
      const [d] = await db.select({ reference: invoiceDrafts.reference }).from(invoiceDrafts).where(eq(invoiceDrafts.id, e.draftId)).limit(1);
      throw new ActionError(`One of those one-off lines is already on draft ${d?.reference ?? e.draftId} (${e.status}). Cancel that draft first if it is wrong.`);
    }
  }
}

export async function prepareInvoiceDraft(input: PrepareInvoiceInput, actorUserId: string | null) {
  const conn = await getConnection("xero");
  const cfg = conn.config as XeroConfig;
  const settings = await getAppSettings();
  const accountCode = cfg.defaultAccountCode ?? "200";
  const taxType = cfg.defaultTaxType ?? "OUTPUT2";
  let lines: InvoiceDraftLine[] = [];
  let description = input.description ?? null;
  let settledPeriodEnd: string | null = null;
  let purchaseOrderRef: string | null = null;
  const settle: { contractId: string; periodEnd: string }[] = [];
  let contractIds: string[] | null = null;
  /** What the reference is built from: the agreements' CRM references (or names), or the opportunity's title. */
  const refParts: string[] = [];
  /** True when the draft carries nothing but one-off lines (the reference says so). */
  let oneOffOnly = false;
  if (input.adHoc) {
    if (!input.adHoc.lines.length) throw new ActionError("Add at least one line.");
    const [co] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, input.companyId)).limit(1);
    if (!co) throw new ActionError("Company not found.");
    for (const l of input.adHoc.lines) {
      if (!l.description.trim()) throw new ActionError("Every line needs a description.");
      lines.push({ description: l.description.trim(), quantity: l.quantity, unitAmount: round(l.unitAmount), accountCode: l.hardware ? (cfg.hardwareAccountCode ?? accountCode) : accountCode, taxType });
    }
    description ??= `${co.name} — ad hoc invoice`;
    refParts.push(input.adHoc.reference?.trim() || co.name);
    input = { ...input, contractId: null, opportunityId: null, periodStart: null, periodEnd: null };
  } else if (input.contracts?.length) {
    // Consolidated: every agreement's lines, grouped by agreement, in one draft for the customer.
    const names: string[] = [];
    let missed = 0;
    let spanStart = null as string | null;
    let spanEnd = null as string | null;
    contractIds = [];
    for (const part of input.contracts) {
      const found = await contractWithLines(part.contractId);
      if (!found) throw new ActionError("Contract not found.");
      const { contract: c, lines: cl } = found;
      if (c.companyId !== input.companyId) throw new ActionError(`${c.name} belongs to another customer; a consolidated invoice covers one customer.`);
      const oneOffIds = part.oneOffLineIds ?? [];
      if (!part.items.length && !oneOffIds.length) continue;
      const entries = (await draftLineEntries([c.id])).get(c.id) ?? [];
      const built = part.items.length ? await buildLinesForItems(c, cl, part.items, entries, accountCode, taxType) : [];
      if (oneOffIds.length) await checkOneOffsFree(c.id, oneOffIds, entries);
      built.push(...buildOneOffLines(cl, oneOffIds, accountCode, cfg.hardwareAccountCode, taxType));
      lines.push(...built.map((l) => ({ ...l, description: input.contracts!.length > 1 ? `${c.name} · ${l.description}` : l.description })));
      const span = itemsSpan(part.items);
      if (span) {
        spanStart = spanStart === null || span.periodStart < spanStart ? span.periodStart : spanStart;
        spanEnd = spanEnd === null || span.periodEnd > spanEnd ? span.periodEnd : spanEnd;
      }
      missed += part.items.filter((i) => i.missed).length;
      names.push(c.name);
      refParts.push(c.reference?.trim() || c.name);
      if (span) settle.push({ contractId: c.id, periodEnd: span.periodEnd });
      contractIds.push(c.id);
      purchaseOrderRef ??= c.purchaseOrderRef;
    }
    if (!lines.length) throw new ActionError("Nothing to invoice for those agreements.");
    oneOffOnly = spanStart === null;
    description ??= `${names.join(" + ")} — consolidated billing${missed ? ` (includes ${missed} missed period${missed === 1 ? "" : "s"})` : ""}`;
    input = { ...input, contractId: null, periodStart: spanStart, periodEnd: spanEnd };
  } else if (input.contractId) {
    const found = await contractWithLines(input.contractId);
    if (!found) throw new ActionError("Contract not found.");
    const { contract: c, lines: cl } = found;
    const entries = (await draftLineEntries([c.id])).get(c.id) ?? [];
    const oneOffIds = input.oneOffLineIds ?? [];
    let items: PlannedItem[];
    if (input.items?.length) items = input.items;
    else if (input.periodStart && input.periodEnd) items = planManualItems(c, cl, input.periodStart, input.periodEnd);
    else if (oneOffIds.length) items = [];
    else {
      // No period given: the contract's current period for every recurring line, whether or not it was invoiced (a deliberate manual action).
      const today = new Date().toISOString().slice(0, 10);
      const current = billingPeriodFor(c.startDate, c.billingFrequency, today, c.endDate, c.billingDay);
      if (!current) throw new ActionError("This contract has no billing period for today: it has not started, has ended, or does not recur. Enter a period.");
      items = planManualItems(c, cl, current.periodStart, current.periodEnd);
    }
    if (!items.length && !oneOffIds.length) throw new ActionError("Nothing to invoice for that period: no recurring line is due in it.");
    lines = items.length ? await buildLinesForItems(c, cl, items, entries, accountCode, taxType) : [];
    if (oneOffIds.length) {
      await checkOneOffsFree(c.id, oneOffIds, entries);
      const oneOffLines = buildOneOffLines(cl, oneOffIds, accountCode, cfg.hardwareAccountCode, taxType);
      if (oneOffLines.length !== new Set(oneOffIds).size) throw new ActionError("One of those lines is not a one-off line of this contract.");
      lines.push(...oneOffLines);
    }
    const span = itemsSpan(items);
    const missed = items.filter((i) => i.missed).length;
    oneOffOnly = !span;
    description ??= span ? `${c.name} — ${c.billingFrequency} billing${missed ? ` (includes ${missed} missed period${missed === 1 ? "" : "s"})` : ""}${oneOffIds.length ? ` (includes ${oneOffIds.length} one-off line${oneOffIds.length === 1 ? "" : "s"})` : ""}` : `${c.name} — one-off`;
    if (span) {
      settledPeriodEnd = span.periodEnd;
      settle.push({ contractId: c.id, periodEnd: span.periodEnd });
    }
    refParts.push(c.reference?.trim() || c.name);
    purchaseOrderRef = c.purchaseOrderRef;
    input = { ...input, periodStart: span?.periodStart ?? null, periodEnd: span?.periodEnd ?? null };
  } else if (input.opportunityId) {
    const [o] = await db.select().from(opportunities).where(eq(opportunities.id, input.opportunityId)).limit(1);
    if (!o) throw new ActionError("Opportunity not found.");
    const ol = await db.select().from(opportunityLines).where(eq(opportunityLines.opportunityId, input.opportunityId)).orderBy(opportunityLines.sortOrder);
    for (const l of ol) {
      if (l.revenueType === "recurring") continue;
      lines.push({ description: l.description, quantity: Number(l.quantity), unitAmount: round(Number(l.unitPrice)), accountCode: l.revenueType === "hardware" ? (cfg.hardwareAccountCode ?? accountCode) : accountCode, taxType });
    }
    description ??= `${o.title} — one-off`;
    refParts.push(o.title);
  }
  if (!lines.length) throw new ActionError("Nothing to invoice: no recurring lines on the contract or no one-off lines on the opportunity.");
  const today = new Date().toISOString().slice(0, 10);
  if (input.invoiceDate && !/^\d{4}-\d{2}-\d{2}$/.test(input.invoiceDate)) throw new ActionError("Invoice date must be YYYY-MM-DD.");
  const invoiceDate = input.invoiceDate || today;
  const due = new Date(new Date(invoiceDate + "T00:00:00Z").getTime() + (cfg.dueDays ?? 30) * 86400000).toISOString().slice(0, 10);
  const subTotal = lines.reduce((a, l) => a + l.quantity * l.unitAmount, 0);
  const refBase = refParts.length ? `${[...new Set(refParts)].join(" + ")}${oneOffOnly ? " one-off" : ""} ${(input.periodStart ?? invoiceDate).slice(0, 7)}` : "";
  const id = await db.transaction(async (tx) => {
    const [row] = await tx.insert(invoiceDrafts).values({ companyId: input.companyId, contractId: input.contractId ?? null, contractIds, purchaseOrderRef, opportunityId: input.opportunityId ?? null, reference: `pending-${crypto.randomUUID()}`, description, currencyCode: settings.currency, invoiceDate, dueDate: due, periodStart: input.periodStart ?? null, periodEnd: input.periodEnd ?? null, lines, subTotal: String(round(subTotal)), preparedByUserId: actorUserId }).returning({ id: invoiceDrafts.id });
    await tx.update(invoiceDrafts).set({ reference: await uniqueReference(tx, refBase, row.id) }).where(eq(invoiceDrafts.id, row.id));
    // Changes dated on or before the end of this period are now accounted for by this draft (traceability only; the history itself is never cleared).
    void settledPeriodEnd;
    for (const s of settle) {
      await tx.update(contractLineChanges).set({ settledByDraftId: row.id }).where(and(eq(contractLineChanges.contractId, s.contractId), isNull(contractLineChanges.settledByDraftId), sql`${contractLineChanges.effectiveFrom} <= ${s.periodEnd}`));
    }
    await audit({ actorUserId, action: "invoice.prepare", entityType: "invoice_draft", entityId: row.id, details: { companyId: input.companyId, lines: lines.length, subTotal, periodStart: input.periodStart ?? null, periodEnd: input.periodEnd ?? null } }, tx);
    return row.id;
  });
  return id;
}

/** The lines a manual preparation would produce for a period, without creating anything. */
export async function previewContractInvoice(contractId: string, periodStart: string, periodEnd: string) {
  const conn = await getConnection("xero");
  const cfg = conn.config as XeroConfig;
  const found = await contractWithLines(contractId);
  if (!found) throw new ActionError("Contract not found.");
  const { contract: c, lines: cl } = found;
  const entries = (await draftLineEntries([c.id])).get(c.id) ?? [];
  const items = planManualItems(c, cl, periodStart, periodEnd);
  const lines = items.length ? await buildLinesForItems(c, cl, items, entries, cfg.defaultAccountCode ?? "200", cfg.defaultTaxType ?? "OUTPUT2") : [];
  const net = round(lines.reduce((a, l) => a + l.quantity * l.unitAmount, 0));
  // Already-drafted periods inside the span, so the person knows a second draft would double up.
  const covered = items.filter((i) => entries.some((e) => e.line.contractLineId === i.lineId && e.line.calc && (e.line.calc.kind === "period" || e.line.calc.kind === "prorata") && e.line.calc.from === i.period.periodStart)).map((i) => `${i.description} (${i.period.periodStart} to ${i.period.periodEnd})`);
  return { lines, net, covered };
}

/**
 * Has the contract behind a draft changed since the draft was prepared? Lists
 * the dated changes recorded after preparation and whether the contract header
 * or a line was edited, so finance can see why the draft may be out of date.
 */
export async function draftStaleness(d: { contractId: string | null; contractIds?: string[] | null; createdAt: Date; status: string }) {
  const ids = d.contractId ? [d.contractId] : (d.contractIds ?? []);
  if (!ids.length || !["draft", "failed", "approved"].includes(d.status)) return null;
  const heads = await db.select({ updatedAt: contracts.updatedAt }).from(contracts).where(inArray(contracts.id, ids));
  if (!heads.length) return null;
  const [lineAgg] = await db.select({ latest: sql<Date | null>`max(${contractLines.updatedAt})` }).from(contractLines).where(inArray(contractLines.contractId, ids));
  const changes = await db.select().from(contractLineChanges).where(and(inArray(contractLineChanges.contractId, ids), sql`${contractLineChanges.recordedAt} > ${d.createdAt}`)).orderBy(desc(contractLineChanges.recordedAt));
  const headerChanged = heads.some((c) => c.updatedAt > d.createdAt);
  const linesChanged = Boolean(lineAgg?.latest && new Date(lineAgg.latest) > d.createdAt);
  if (!headerChanged && !linesChanged && !changes.length) return null;
  return { since: d.createdAt, headerChanged, linesChanged, changes: changes.map((x) => ({ id: x.id, lineDescription: x.lineDescription, field: x.field, previousValue: x.previousValue, newValue: x.newValue, effectiveFrom: x.effectiveFrom, reason: x.reason, recordedAt: x.recordedAt })) };
}

/**
 * Cancels a stale draft and prepares a fresh one for the same stretch of
 * periods from the contract as it stands now. The old draft keeps its history
 * (status cancelled); its changes and coverage are handed to the new one.
 */
export async function reprepareInvoiceDraft(id: string, actorUserId: string) {
  const [d] = await db.select().from(invoiceDrafts).where(eq(invoiceDrafts.id, id)).limit(1);
  if (!d) throw new ActionError("Draft not found.");
  if ((!d.contractId && !d.contractIds?.length) || !d.periodStart || !d.periodEnd) throw new ActionError("Only drafts prepared from a contract period can be re-prepared.");
  if (d.status === "created") throw new ActionError("This invoice already exists in Xero. Void it there and prepare a new draft if needed.");
  if (d.status === "cancelled") throw new ActionError("This draft was cancelled.");
  await cancelInvoiceDraft(id, actorUserId);
  const baseDescription = d.description?.replace(/ \(re-prepared.*\)$/, "");
  if (!d.contractId) {
    const parts: { contractId: string; items: PlannedItem[] }[] = [];
    for (const cid of d.contractIds!) {
      const f = await contractWithLines(cid);
      if (!f) continue;
      const entries = (await draftLineEntries([cid])).get(cid) ?? [];
      const items = planSpanItems(f.contract, f.lines, entries, d.periodStart, d.periodEnd);
      if (items.length) parts.push({ contractId: cid, items });
    }
    if (!parts.length) throw new ActionError("Nothing is due for that stretch any more. The old draft has been cancelled.");
    const newId = await prepareInvoiceDraft({ companyId: d.companyId, contracts: parts, invoiceDate: d.invoiceDate, description: baseDescription ? `${baseDescription} (re-prepared from ${d.reference})` : null }, actorUserId);
    await audit({ actorUserId, action: "invoice.draft.reprepare", entityType: "invoice_draft", entityId: newId, details: { from: id, reference: d.reference } });
    return newId;
  }
  const found = await contractWithLines(d.contractId);
  if (!found) throw new ActionError("Contract not found.");
  const entries = (await draftLineEntries([d.contractId])).get(d.contractId) ?? [];
  const items = planSpanItems(found.contract, found.lines, entries, d.periodStart, d.periodEnd);
  if (!items.length) throw new ActionError("Nothing is due for that stretch any more (the contract no longer has recurring lines in it). The old draft has been cancelled.");
  const newId = await prepareInvoiceDraft({ companyId: d.companyId, contractId: d.contractId, items, invoiceDate: d.invoiceDate, description: d.description?.replace(/ \(re-prepared.*\)$/, "") ? `${d.description.replace(/ \(re-prepared.*\)$/, "")} (re-prepared from ${d.reference})` : null }, actorUserId);
  await audit({ actorUserId, action: "invoice.draft.reprepare", entityType: "invoice_draft", entityId: newId, details: { from: id, reference: d.reference } });
  return newId;
}

export async function updateInvoiceDraft(id: string, patch: { invoiceDate: string; dueDate: string; description: string | null; lines: InvoiceDraftLine[]; notes: string | null }, actorUserId: string) {
  const [d] = await db.select().from(invoiceDrafts).where(eq(invoiceDrafts.id, id)).limit(1);
  if (!d) throw new ActionError("Draft not found.");
  if (d.status !== "draft" && d.status !== "failed") throw new ActionError("Only unapproved drafts can be edited.");
  if (!patch.lines.length) throw new ActionError("Add at least one line.");
  const subTotal = patch.lines.reduce((a, l) => a + l.quantity * l.unitAmount, 0);
  await db.update(invoiceDrafts).set({ ...patch, subTotal: String(round(subTotal)), status: "draft", lastError: null, updatedAt: new Date() }).where(eq(invoiceDrafts.id, id));
  await audit({ actorUserId, action: "invoice.draft.update", entityType: "invoice_draft", entityId: id, details: { lines: patch.lines.length, subTotal } });
}

export async function cancelInvoiceDraft(id: string, actorUserId: string) {
  const [d] = await db.select().from(invoiceDrafts).where(eq(invoiceDrafts.id, id)).limit(1);
  if (!d) throw new ActionError("Draft not found.");
  if (d.status === "created") throw new ActionError("This invoice already exists in Xero. Void it there if needed.");
  await db.update(invoiceDrafts).set({ status: "cancelled", updatedAt: new Date() }).where(eq(invoiceDrafts.id, id));
  // The changes this draft accounted for are open again for the next one.
  await db.update(contractLineChanges).set({ settledByDraftId: null }).where(eq(contractLineChanges.settledByDraftId, id));
  await audit({ actorUserId, action: "invoice.draft.cancel", entityType: "invoice_draft", entityId: id });
}

/**
 * Approval by an authorised user creates the DRAFT invoice in Xero exactly
 * once (idempotency key = draft id; Xero also receives an Idempotency-Key).
 * On retry after a failure the draft is looked up by Reference first.
 */
/** An approval still marked in progress after this long is treated as uncertain and may be retried (the ledger reconciles by reference first). */
export const APPROVAL_STALE_MS = 10 * 60_000;

export async function approveAndCreateInvoice(id: string, actorUserId: string | null) {
  const resolved = await getXeroClient();
  if (!resolved) throw new ActionError("Xero is not connected.");
  const [d] = await db.select().from(invoiceDrafts).where(eq(invoiceDrafts.id, id)).limit(1);
  if (!d) throw new ActionError("Draft not found.");
  if (d.status === "created") return { invoiceId: d.xeroInvoiceId!, reused: true };
  if (d.status === "cancelled") throw new ActionError("This draft was cancelled.");
  if (!d.lines.length) throw new ActionError("The draft has no lines.");
  const link = await getLink("xero", "company", d.companyId);
  if (!link) throw new ActionError("Link this company to a Xero contact first (Integrations → Xero → Mapping).");
  const conn = await getConnection("xero");
  const cfg = conn.config as XeroConfig;
  // Claim the draft in one statement so two approvals at once cannot both proceed. An approval that never settled
  // (process died mid-call) may be retried after APPROVAL_STALE_MS; the ledger then reconciles by reference first.
  const staleBefore = new Date(Date.now() - APPROVAL_STALE_MS);
  const claimed = await db
    .update(invoiceDrafts)
    .set({ status: "approved", approvedByUserId: actorUserId, approvedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(invoiceDrafts.id, id), or(inArray(invoiceDrafts.status, ["draft", "failed"]), and(eq(invoiceDrafts.status, "approved"), sql`${invoiceDrafts.approvedAt} < ${staleBefore}`))))
    .returning({ id: invoiceDrafts.id });
  if (!claimed.length) {
    const [now] = await db.select({ status: invoiceDrafts.status, xeroInvoiceId: invoiceDrafts.xeroInvoiceId }).from(invoiceDrafts).where(eq(invoiceDrafts.id, id)).limit(1);
    if (now?.status === "created") return { invoiceId: now.xeroInvoiceId!, reused: true };
    throw new ActionError("This draft is being approved already. Refresh in a moment to see the outcome.");
  }
  await audit({ actorUserId, action: "invoice.approve", entityType: "invoice_draft", entityId: id, details: { reference: d.reference, subTotal: d.subTotal, currency: d.currencyCode } });
  try {
    const { result, reused } = await runOutbound("xero", `xero:invoice:${id}`, "invoice.create", actorUserId, {
      requestSummary: { reference: d.reference, contactId: link.externalId, lines: d.lines.length, subTotal: d.subTotal },
      perform: async () => {
        const inv = await resolved.client.createDraftInvoice({ contactId: link.externalId, reference: d.reference, date: d.invoiceDate, dueDate: d.dueDate, currencyCode: d.currencyCode, lineAmountTypes: d.lineAmountTypes as "Exclusive", brandingThemeId: cfg.brandingThemeId || undefined, url: `${process.env.APP_URL ?? ""}/billing/drafts/${id}`, lineItems: d.purchaseOrderRef ? d.lines.map((l, i) => (i === 0 ? { ...l, description: `${l.description} (PO ${d.purchaseOrderRef})` } : l)) : d.lines }, `xero:invoice:${id}`);
        await upsertInvoice(inv);
        return { externalId: inv.InvoiceID, summary: { invoiceNumber: inv.InvoiceNumber, total: inv.Total } as Record<string, unknown> };
      },
      reconcile: async () => {
        const hits = await resolved.client.listInvoices({ page: 1, where: `Reference=="${d.reference}"` });
        const hit = hits.find((h) => h.Status !== "DELETED" && h.Status !== "VOIDED");
        if (!hit) return null;
        await upsertInvoice(hit);
        return { externalId: hit.InvoiceID, summary: { invoiceNumber: hit.InvoiceNumber, reconciled: true } as Record<string, unknown> };
      },
    });
    const [mirror] = await db.select({ number: xeroInvoices.invoiceNumber }).from(xeroInvoices).where(eq(xeroInvoices.invoiceId, result.externalId)).limit(1);
    await db.update(invoiceDrafts).set({ status: "created", xeroInvoiceId: result.externalId, xeroInvoiceNumber: mirror?.number ?? (result.summary?.invoiceNumber as string | undefined) ?? null, createdInXeroAt: new Date(), lastError: null, updatedAt: new Date() }).where(eq(invoiceDrafts.id, id));
    await db.update(xeroInvoices).set({ companyId: d.companyId }).where(eq(xeroInvoices.invoiceId, result.externalId));
    await logActivity({ type: "invoice", companyId: d.companyId, entityType: "invoice_draft", entityId: id, title: `Draft invoice ${mirror?.number ?? ""} created in Xero${resolved.mode === "demo" ? " (DEMO)" : ""} — ${d.reference}, ${fmt(d.subTotal, d.currencyCode)} net`, actorUserId, source: "xero" });
    return { invoiceId: result.externalId, reused };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await db.update(invoiceDrafts).set({ status: "failed", lastError: msg.slice(0, 1000), updatedAt: new Date() }).where(eq(invoiceDrafts.id, id));
    throw new ActionError(`Xero did not accept the invoice: ${msg}. The draft is kept; fix and approve again.`);
  }
}

// ---------------------------------------------------------------------------
// Queries for Finance and company pages
// ---------------------------------------------------------------------------
const INVOICE_SORT = {
  date: xeroInvoices.date,
  due: xeroInvoices.dueDate,
  number: xeroInvoices.invoiceNumber,
  customer: sql`coalesce(${companies.name}, ${xeroContacts.name})`,
  status: xeroInvoices.status,
  total: xeroInvoices.total,
  paid: xeroInvoices.amountPaid,
  outstanding: xeroInvoices.amountDue,
} as const;
export type InvoiceSortKey = keyof typeof INVOICE_SORT;

export async function listXeroInvoices(p: { q?: string; status?: string; companyId?: string; overdueOnly?: boolean; page?: number; pageSize?: number; sort?: string; dir?: string }) {
  const page = p.page ?? 1;
  const pageSize = Math.min(p.pageSize ?? 25, 200);
  // Default: newest invoice date first. Nulls (drafts without a date) always sink to the bottom.
  const sortKey: InvoiceSortKey = p.sort && p.sort in INVOICE_SORT ? (p.sort as InvoiceSortKey) : "date";
  const sortCol = INVOICE_SORT[sortKey];
  const dir = p.dir === "asc" || p.dir === "desc" ? p.dir : "desc";
  const primary = dir === "desc" ? sql`${sortCol} desc nulls last` : sql`${sortCol} asc nulls last`;
  const conds = [
    eq(xeroInvoices.type, "ACCREC"),
    p.q ? or(sql`${xeroInvoices.invoiceNumber} ilike ${"%" + p.q + "%"}`, sql`${xeroInvoices.reference} ilike ${"%" + p.q + "%"}`, sql`${companies.name} ilike ${"%" + p.q + "%"}`, sql`${xeroContacts.name} ilike ${"%" + p.q + "%"}`) : undefined,
    p.status && p.status !== "all" ? eq(xeroInvoices.status, p.status as "DRAFT") : undefined,
    p.companyId ? eq(xeroInvoices.companyId, p.companyId) : undefined,
    p.overdueOnly ? and(eq(xeroInvoices.status, "AUTHORISED"), sql`${xeroInvoices.dueDate} < current_date`) : undefined,
  ].filter(Boolean);
  const where = and(...(conds as [ReturnType<typeof eq>]));
  const base = () => db.select({ inv: xeroInvoices, companyName: companies.name, contactName: xeroContacts.name }).from(xeroInvoices).leftJoin(companies, eq(companies.id, xeroInvoices.companyId)).leftJoin(xeroContacts, eq(xeroContacts.contactId, xeroInvoices.contactId));
  const [rows, [{ total }]] = await Promise.all([
    base().where(where).orderBy(primary, desc(xeroInvoices.date), desc(xeroInvoices.invoiceNumber)).limit(pageSize).offset((page - 1) * pageSize),
    db.select({ total: sql<number>`count(*)`.mapWith(Number) }).from(xeroInvoices).leftJoin(companies, eq(companies.id, xeroInvoices.companyId)).leftJoin(xeroContacts, eq(xeroContacts.contactId, xeroInvoices.contactId)).where(where),
  ]);
  return { rows: rows.map((r) => ({ ...r.inv, companyName: r.companyName, contactName: r.contactName })), total, page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)) };
}

export async function financeTotals() {
  const [row] = await db
    .select({
      outstanding: sql<number>`coalesce(sum(amount_due) filter (where status = 'AUTHORISED'), 0)`.mapWith(Number),
      overdue: sql<number>`coalesce(sum(amount_due) filter (where status = 'AUTHORISED' and due_date < current_date), 0)`.mapWith(Number),
      overdueCount: sql<number>`count(*) filter (where status = 'AUTHORISED' and due_date < current_date)`.mapWith(Number),
      draftsInXero: sql<number>`count(*) filter (where status = 'DRAFT')`.mapWith(Number),
      paidLast30: sql<number>`coalesce(sum(amount_paid) filter (where fully_paid_on_date >= current_date - 30), 0)`.mapWith(Number),
      lastFetched: sql<Date | null>`max(fetched_at)`,
    })
    .from(xeroInvoices)
    .where(eq(xeroInvoices.type, "ACCREC"));
  const [{ pendingDrafts }] = await db.select({ pendingDrafts: sql<number>`count(*)`.mapWith(Number) }).from(invoiceDrafts).where(inArray(invoiceDrafts.status, ["draft", "failed"]));
  return { ...row, pendingDrafts };
}

export async function companyFinancialSummary(companyId: string) {
  const link = await getLink("xero", "company", companyId);
  const [mirror] = link ? await db.select().from(xeroContacts).where(eq(xeroContacts.contactId, link.externalId)).limit(1) : [];
  const [agg] = await db
    .select({
      outstanding: sql<number>`coalesce(sum(amount_due) filter (where status = 'AUTHORISED'), 0)`.mapWith(Number),
      overdue: sql<number>`coalesce(sum(amount_due) filter (where status = 'AUTHORISED' and due_date < current_date), 0)`.mapWith(Number),
      paid12m: sql<number>`coalesce(sum(amount_paid) filter (where date >= current_date - 365), 0)`.mapWith(Number),
      invoiced12m: sql<number>`coalesce(sum(total) filter (where date >= current_date - 365 and status in ('AUTHORISED','PAID')), 0)`.mapWith(Number),
      count: sql<number>`count(*)`.mapWith(Number),
      lastFetched: sql<Date | null>`max(fetched_at)`,
    })
    .from(xeroInvoices)
    .where(and(eq(xeroInvoices.companyId, companyId), eq(xeroInvoices.type, "ACCREC")));
  const invoices = await listXeroInvoices({ companyId, pageSize: 50 });
  const drafts = await db.select().from(invoiceDrafts).where(and(eq(invoiceDrafts.companyId, companyId), inArray(invoiceDrafts.status, ["draft", "approved", "failed"]))).orderBy(desc(invoiceDrafts.createdAt));
  return { link, xeroContact: mirror ?? null, ...agg, invoices: invoices.rows, drafts };
}

/** `status` "pending" means still awaiting creation in Xero (draft, failed or approval in progress); `companyId` limits it to one customer. */
export async function listInvoiceDrafts(status?: string, opts: { companyId?: string } = {}) {
  const rows = await db
    .select({ draft: invoiceDrafts, companyName: companies.name, contractName: contracts.name, opportunityTitle: opportunities.title })
    .from(invoiceDrafts)
    .innerJoin(companies, eq(companies.id, invoiceDrafts.companyId))
    .leftJoin(contracts, eq(contracts.id, invoiceDrafts.contractId))
    .leftJoin(opportunities, eq(opportunities.id, invoiceDrafts.opportunityId))
    .where(and(status === "pending" ? inArray(invoiceDrafts.status, ["draft", "failed", "approved"]) : status && status !== "all" ? eq(invoiceDrafts.status, status as "draft") : undefined, opts.companyId ? eq(invoiceDrafts.companyId, opts.companyId) : undefined))
    .orderBy(desc(invoiceDrafts.createdAt))
    .limit(200);
  const out = rows.map((r) => ({ ...r.draft, companyName: r.companyName, contractName: r.contractName, opportunityTitle: r.opportunityTitle, stale: false }));
  // Stale = the contract changed after the draft was prepared (only drafts still awaiting approval).
  const open = out.filter((d) => (d.contractId || d.contractIds?.length) && (d.status === "draft" || d.status === "failed" || d.status === "approved"));
  if (open.length) {
    const ids = [...new Set(open.flatMap((d) => (d.contractId ? [d.contractId] : (d.contractIds ?? []))))];
    const [heads, lines, changes] = await Promise.all([
      db.select({ id: contracts.id, updatedAt: contracts.updatedAt }).from(contracts).where(inArray(contracts.id, ids)),
      db.select({ contractId: contractLines.contractId, latest: sql<Date | null>`max(${contractLines.updatedAt})` }).from(contractLines).where(inArray(contractLines.contractId, ids)).groupBy(contractLines.contractId),
      db.select({ contractId: contractLineChanges.contractId, latest: sql<Date | null>`max(${contractLineChanges.recordedAt})` }).from(contractLineChanges).where(inArray(contractLineChanges.contractId, ids)).groupBy(contractLineChanges.contractId),
    ]);
    const latest = new Map<string, number>();
    const bump = (id: string, t: Date | string | null | undefined) => { if (t) latest.set(id, Math.max(latest.get(id) ?? 0, new Date(t).getTime())); };
    for (const h of heads) bump(h.id, h.updatedAt);
    for (const l of lines) bump(l.contractId, l.latest);
    for (const c of changes) bump(c.contractId, c.latest);
    for (const d of open) d.stale = (d.contractId ? [d.contractId] : (d.contractIds ?? [])).some((cid) => (latest.get(cid) ?? 0) > d.createdAt.getTime());
  }
  return out;
}

export async function getInvoiceDraft(id: string) {
  const [row] = await db.select({ draft: invoiceDrafts, companyName: companies.name }).from(invoiceDrafts).innerJoin(companies, eq(companies.id, invoiceDrafts.companyId)).where(eq(invoiceDrafts.id, id)).limit(1);
  if (!row) return null;
  const link = await getLink("xero", "company", row.draft.companyId);
  const mirror = row.draft.xeroInvoiceId ? (await db.select().from(xeroInvoices).where(eq(xeroInvoices.invoiceId, row.draft.xeroInvoiceId)).limit(1))[0] : null;
  const stale = await draftStaleness(row.draft);
  return { ...row.draft, companyName: row.companyName, xeroLink: link, xeroInvoice: mirror ?? null, stale, xeroDiff: mirror ? xeroDifference(row.draft, mirror) : null };
}

/** How the invoice in Xero now differs from what was approved: a changed net amount, or voided / deleted. Null when it still matches. */
export function xeroDifference(d: { subTotal: string; currencyCode: string }, m: { subTotal: string | null; status: string; currencyCode: string | null }) {
  const approved = Number(d.subTotal);
  const inXero = m.subTotal === null ? null : Number(m.subTotal);
  const amountChanged = inXero !== null && Math.abs(inXero - approved) >= 0.01;
  const gone = m.status === "VOIDED" || m.status === "DELETED";
  const currencyChanged = Boolean(m.currencyCode && m.currencyCode !== d.currencyCode);
  if (!amountChanged && !gone && !currencyChanged) return null;
  return { approvedSubTotal: approved, xeroSubTotal: inXero, difference: inXero === null ? null : round(inXero - approved), status: m.status, currencyChanged };
}

/** Drafts created in Xero whose invoice has since been changed, voided or deleted there. */
export async function createdDraftsChangedInXero(limit = 20) {
  const rows = await db
    .select({ draft: invoiceDrafts, companyName: companies.name, mirror: xeroInvoices })
    .from(invoiceDrafts)
    .innerJoin(companies, eq(companies.id, invoiceDrafts.companyId))
    .innerJoin(xeroInvoices, eq(xeroInvoices.invoiceId, invoiceDrafts.xeroInvoiceId))
    .where(eq(invoiceDrafts.status, "created"))
    .orderBy(desc(invoiceDrafts.createdInXeroAt))
    .limit(500);
  return rows
    .map((r) => ({ id: r.draft.id, reference: r.draft.reference, companyId: r.draft.companyId, companyName: r.companyName, xeroInvoiceNumber: r.draft.xeroInvoiceNumber, currencyCode: r.draft.currencyCode, diff: xeroDifference(r.draft, r.mirror) }))
    .filter((r) => r.diff)
    .slice(0, limit);
}

const num = (v: unknown) => (v === null || v === undefined ? null : String(v));
const round = (n: number) => Math.round(n * 100) / 100;
const fmt = (v: string | number | null, currency: string | null) => {
  const n = v === null ? 0 : Number(v);
  return new Intl.NumberFormat("en-GB", { style: "currency", currency: currency ?? "GBP" }).format(n);
};

// ---------------------------------------------------------------------------
// Import: Xero customers that have no CRM company yet
// ---------------------------------------------------------------------------
type XeroAddress = { AddressType?: string; AddressLine1?: string; AddressLine2?: string; AddressLine3?: string; City?: string; Region?: string; PostalCode?: string; Country?: string };

function contactToCompanyInput(c: typeof xeroContacts.$inferSelect) {
  const addresses = (c.addresses ?? []) as XeroAddress[];
  const addr = addresses.find((a) => a.AddressType === "STREET" && (a.AddressLine1 || a.City)) ?? addresses.find((a) => a.AddressLine1 || a.City) ?? null;
  const phone = (c.phones ?? []).find((p) => p.type === "DEFAULT" && p.number) ?? (c.phones ?? []).find((p) => p.number) ?? null;
  const country = addr?.Country?.trim();
  const countryCode = !country ? "" : country.length === 2 ? country : /united kingdom|^uk$|great britain|england|scotland|wales/i.test(country) ? "GB" : "";
  return {
    name: c.name,
    status: "customer" as const,
    email: c.emailAddress ?? "",
    phone: phone ? [phone.countryCode, phone.areaCode, phone.number].filter(Boolean).join(" ") : "",
    companyNumber: c.companyNumber ?? "",
    vatNumber: c.taxNumber ?? "",
    addressLine1: addr?.AddressLine1 ?? "",
    addressLine2: [addr?.AddressLine2, addr?.AddressLine3].filter(Boolean).join(", "),
    city: addr?.City ?? "",
    region: addr?.Region ?? "",
    postcode: addr?.PostalCode ?? "",
    country: countryCode,
    notes: "",
  };
}

/** Active Xero customers with no CRM link, each with the best existing-company match (if any) so the UI can offer Link instead of Create. */
export async function listUnlinkedXeroCustomers() {
  const links = await listLinks("xero", "company");
  const linkedExternal = new Set(links.map((l) => l.externalId));
  const linkedLocal = new Set(links.map((l) => l.localId));
  const rows = await db.select().from(xeroContacts).where(customerCandidate).orderBy(xeroContacts.name);
  const out = [];
  for (const c of rows) {
    if (linkedExternal.has(c.contactId)) continue;
    const dupes = await findDuplicateCompanies({ name: c.name, email: c.emailAddress, companyNumber: c.companyNumber, vatNumber: c.taxNumber });
    const match = dupes.find((d) => d.confidence === "high" || d.reason === "exact_name") ?? dupes[0] ?? null;
    out.push({ contactId: c.contactId, name: c.name, emailAddress: c.emailAddress, outstanding: Number(c.outstanding ?? 0), overdue: Number(c.overdue ?? 0), match: match ? { ...match, alreadyLinked: linkedLocal.has(match.id) } : null });
  }
  return out;
}

export type XeroImportResult = { contactId: string; name: string; action: "created" | "linked" | "skipped"; companyId?: string; reason?: string };

/**
 * Turns one Xero customer into a CRM company (status customer, address, VAT/company number, phone, email)
 * and links it. If a high-confidence duplicate company already exists and is unlinked, links that instead of
 * creating a second record. Idempotent: an already-linked contact is skipped.
 */
export async function importXeroContactAsCompany(contactId: string, actorUserId: string, opts?: { linkExistingId?: string | null }): Promise<XeroImportResult> {
  const [c] = await db.select().from(xeroContacts).where(eq(xeroContacts.contactId, contactId)).limit(1);
  if (!c) throw new ActionError("That Xero contact is not in the mirror. Run a sync first.");
  if (await getLinkByExternal("xero", "company", contactId)) return { contactId, name: c.name, action: "skipped", reason: "already linked" };
  const links = await listLinks("xero", "company");
  const linkedLocal = new Set(links.map((l) => l.localId));
  let targetId = opts?.linkExistingId ?? null;
  if (!targetId) {
    // Company number, VAT number, email domain or an exact (normalised) name are safe enough to link rather than create a second record.
    const dupes = (await findDuplicateCompanies({ name: c.name, email: c.emailAddress, companyNumber: c.companyNumber, vatNumber: c.taxNumber })).filter((d) => d.confidence === "high" || d.reason === "exact_name");
    const free = dupes.find((d) => !linkedLocal.has(d.id));
    if (dupes.length && !free) return { contactId, name: c.name, action: "skipped", reason: `looks like "${dupes[0].name}", which is already linked to another Xero contact` };
    targetId = free?.id ?? null;
  } else if (linkedLocal.has(targetId)) {
    throw new ActionError("That company is already linked to another Xero contact.");
  }
  if (targetId) {
    await linkCompanyToXeroContact(targetId, contactId, actorUserId);
    return { contactId, name: c.name, action: "linked", companyId: targetId };
  }
  const input = companySchema.parse(contactToCompanyInput(c));
  const companyId = await createCompany(input, actorUserId, { skipDuplicateCheck: true });
  await createLink({ provider: "xero", entityType: "company", localId: companyId, externalId: contactId, externalName: c.name, source: "import" }, actorUserId);
  await db.update(xeroInvoices).set({ companyId }).where(and(eq(xeroInvoices.contactId, contactId), isNull(xeroInvoices.companyId)));
  if (c.firstName || c.lastName) {
    await createContact(contactSchema.parse({ companyId, firstName: c.firstName || c.lastName, lastName: c.firstName ? (c.lastName ?? "") : "", email: c.emailAddress ?? "", roles: ["billing"], isPrimary: true }), actorUserId, { skipDuplicateCheck: true }).catch(() => undefined);
  }
  await logActivity({ type: "sync", companyId, title: `Imported from Xero contact "${c.name}"`, actorUserId, source: "xero" });
  await audit({ actorUserId, action: "xero.contact.import", entityType: "company", entityId: companyId, details: { contactId, name: c.name } });
  return { contactId, name: c.name, action: "created", companyId };
}

export async function importAllXeroCustomers(actorUserId: string) {
  const pending = await listUnlinkedXeroCustomers();
  const results: XeroImportResult[] = [];
  for (const p of pending) results.push(await importXeroContactAsCompany(p.contactId, actorUserId));
  return { created: results.filter((r) => r.action === "created").length, linked: results.filter((r) => r.action === "linked").length, skipped: results.filter((r) => r.action === "skipped"), results };
}

// ---------------------------------------------------------------------------
// Import: Xero repeating invoices → draft contracts
// ---------------------------------------------------------------------------
type Frequency = "monthly" | "quarterly" | "annual";

/** Maps a Xero schedule to a CRM billing frequency, or explains why it can't be. */
export function repeatingFrequency(schedule: XeroRepeatingInvoiceRaw["Schedule"]): { frequency: Frequency } | { reason: string } {
  const period = schedule?.Period ?? 1;
  if (schedule?.Unit === "WEEKLY") return { reason: `billed every ${period} week${period === 1 ? "" : "s"}; the CRM supports monthly, quarterly and annual only` };
  if (period === 1) return { frequency: "monthly" };
  if (period === 3) return { frequency: "quarterly" };
  if (period === 12) return { frequency: "annual" };
  return { reason: `billed every ${period} months, which is not a supported billing frequency` };
}

function guessPricingModel(description: string): ContractLineInput["pricingModel"] {
  const d = description.toLowerCase();
  if (/\b(device|devices|endpoint|endpoints|workstation|workstations|server|servers|pc|pcs|laptop|laptops|machine|machines)\b/.test(d)) return "per_device";
  if (/\b(user|users|seat|seats|mailbox|mailboxes|licence|licences|license|licenses|per person|staff)\b/.test(d)) return "per_user";
  return "fixed";
}

function guessCategory(text: string): ProductInput["category"] {
  const d = text.toLowerCase();
  if (/(microsoft ?365|m365|office ?365|o365|exchange|sharepoint|teams|business (basic|standard|premium))/.test(d)) return "microsoft_365";
  if (/(backup|replication|disaster recovery|\bdr\b|archiv)/.test(d)) return "backup";
  if (/(security|edr|mdr|antivirus|anti-virus|endpoint protection|firewall|mfa|phishing|siem|threat|vulnerab)/.test(d)) return "security";
  if (/(network|switch|router|wifi|wi-fi|access point|broadband|leased line|vpn|sd-wan)/.test(d)) return "networking";
  if (/(hardware|laptop|desktop|monitor|printer|equipment)/.test(d)) return "hardware";
  if (/(consult|project|professional services|day rate|on-site|onsite)/.test(d)) return "consultancy";
  if (/(managed|support|rmm|patch|helpdesk|help desk|monitoring)/.test(d)) return "managed_it";
  return "other";
}

/**
 * Creates a catalogue product for a Xero item code the CRM has never seen, using the Xero item
 * record (name, sale price, purchase price as cost) when it exists and the invoice line otherwise.
 * Per-device products are flagged for NinjaOne comparison so imported contracts get device checks.
 */
async function ensureProductForItemCode(code: string, line: { description: string; unitPrice: number; frequency: Frequency }, items: Map<string, XeroItemRaw>, actorUserId: string) {
  const item = items.get(code.toUpperCase()) ?? null;
  const name = (item?.Name ?? line.description).slice(0, 200);
  const text = `${name} ${item?.Description ?? ""} ${line.description}`;
  const pricingModel = guessPricingModel(text);
  const input = productSchema.parse({
    sku: code,
    name,
    category: guessCategory(text),
    description: item?.Description ?? "",
    pricingModel,
    revenueType: "recurring",
    billingFrequency: line.frequency,
    unitPrice: Math.round((item?.SalesDetails?.UnitPrice ?? line.unitPrice) * 100) / 100,
    unitCost: item?.PurchaseDetails?.UnitPrice !== undefined ? Math.round(item.PurchaseDetails.UnitPrice * 100) / 100 : "",
    countsAsManagedDevice: pricingModel === "per_device" ? "true" : "false",
    active: "true",
  });
  const id = await createProduct(input, actorUserId);
  await audit({ actorUserId, action: "xero.item.import", entityType: "product", entityId: id, details: { code, fromXeroItem: Boolean(item) } });
  return { id, input };
}

export async function listXeroRepeatingInvoices() {
  const resolved = await getXeroClient();
  if (!resolved) return { rows: [], mode: null as "live" | "demo" | null };
  const [raw, companyLinks, contractLinks] = await Promise.all([resolved.client.listRepeatingInvoices(), listLinks("xero", "company"), listLinks("xero", "contract")]);
  const companyByContact = new Map(companyLinks.map((l) => [l.externalId, l.localId]));
  const contractByTemplate = new Map(contractLinks.map((l) => [l.externalId, l.localId]));
  const companyIds = [...new Set(companyByContact.values())];
  const names = companyIds.length ? await db.select({ id: companies.id, name: companies.name }).from(companies).where(inArray(companies.id, companyIds)) : [];
  const nameById = new Map(names.map((c) => [c.id, c.name]));
  const rows = raw
    .filter((r) => r.Type === "ACCREC" && r.Status !== "DELETED")
    .map((r) => {
      const companyId = r.Contact?.ContactID ? (companyByContact.get(r.Contact.ContactID) ?? null) : null;
      const freq = repeatingFrequency(r.Schedule);
      const monthly = "frequency" in freq ? (r.SubTotal ?? 0) / (freq.frequency === "annual" ? 12 : freq.frequency === "quarterly" ? 3 : 1) : null;
      return {
        id: r.RepeatingInvoiceID,
        reference: r.Reference ?? null,
        status: r.Status,
        contactId: r.Contact?.ContactID ?? null,
        contactName: r.Contact?.Name ?? null,
        companyId,
        companyName: companyId ? (nameById.get(companyId) ?? null) : null,
        schedule: r.Schedule?.Unit === "WEEKLY" ? `every ${r.Schedule.Period ?? 1} week(s)` : `every ${r.Schedule?.Period ?? 1} month(s)`,
        frequency: "frequency" in freq ? freq.frequency : null,
        unsupportedReason: "reason" in freq ? freq.reason : null,
        nextDate: xeroDateOnly(r.Schedule?.NextScheduledDate),
        endDate: xeroDateOnly(r.Schedule?.EndDate),
        lineCount: r.LineItems?.length ?? 0,
        subTotal: r.SubTotal ?? 0,
        monthlyValue: monthly,
        inclusive: r.LineAmountTypes === "Inclusive",
        contractId: contractByTemplate.get(r.RepeatingInvoiceID) ?? null,
      };
    })
    .sort((a, b) => (a.companyName ?? a.contactName ?? "").localeCompare(b.companyName ?? b.contactName ?? ""));
  return { rows, mode: resolved.mode };
}

export type RepeatingImportResult = { id: string; reference: string | null; action: "created" | "skipped"; contractId?: string; reason?: string; productsCreated?: number };

/**
 * Creates a DRAFT contract from one repeating invoice template: one recurring line per Xero line item,
 * priced tax-exclusive, matched to catalogue products by item code (which sets the pricing model, cost
 * and device-count comparison). The contract is linked to the template so re-running never duplicates.
 * Nothing is activated automatically; a person reviews the draft.
 */
export async function importRepeatingInvoiceAsContract(templateId: string, actorUserId: string, opts?: { items?: Map<string, XeroItemRaw> | null; createProducts?: boolean }): Promise<RepeatingImportResult> {
  const resolved = await getXeroClient();
  if (!resolved) throw new ActionError("Xero is not connected.");
  const all = await resolved.client.listRepeatingInvoices();
  const r = all.find((x) => x.RepeatingInvoiceID === templateId);
  if (!r) throw new ActionError("That repeating invoice no longer exists in Xero.");
  const ref = r.Reference ?? null;
  if (await getLinkByExternal("xero", "contract", templateId)) return { id: templateId, reference: ref, action: "skipped", reason: "already imported" };
  if (r.Type !== "ACCREC") return { id: templateId, reference: ref, action: "skipped", reason: "supplier bill, not a sales template" };
  // Xero's DRAFT status on a template means "generated invoices are saved as drafts for approval", not "unused"; only DELETED is excluded.
  if (r.Status === "DELETED") return { id: templateId, reference: ref, action: "skipped", reason: "template is deleted in Xero" };
  const link = r.Contact?.ContactID ? await getLinkByExternal("xero", "company", r.Contact.ContactID) : null;
  if (!link) return { id: templateId, reference: ref, action: "skipped", reason: `Xero contact "${r.Contact?.Name ?? "unknown"}" is not linked to a CRM company; import or link it first` };
  const freq = repeatingFrequency(r.Schedule);
  if ("reason" in freq) return { id: templateId, reference: ref, action: "skipped", reason: freq.reason };
  const products = await listProducts({ includeInactive: true });
  const bySku = new Map<string, { id: string; name: string; pricingModel: ContractLineInput["pricingModel"]; unitCost: string | null; countsAsManagedDevice: boolean }>(products.filter((p) => p.sku).map((p) => [p.sku!.toUpperCase(), p]));
  let items: Map<string, XeroItemRaw> | null = opts?.items ?? null;
  const createdProducts: string[] = [];
  const notes: string[] = [`Imported from Xero repeating invoice ${ref ? `"${ref}" ` : ""}(${templateId}) on ${new Date().toISOString().slice(0, 10)}. Review the lines, then set the status to active.`];
  if (r.Status === "DRAFT") notes.push("The Xero template saves each generated invoice as a draft for approval.");
  if (r.LineAmountTypes === "Inclusive") notes.push("Xero amounts are tax-inclusive; unit prices were converted to tax-exclusive using each line's tax amount.");
  const lines: ContractLineInput[] = [];
  for (const li of r.LineItems ?? []) {
    const qty = Number(li.Quantity ?? 1) || 1;
    let unit = Number(li.UnitAmount ?? 0);
    if (r.LineAmountTypes === "Inclusive") {
      const exclusive = Number(li.LineAmount ?? unit * qty) - Number(li.TaxAmount ?? 0);
      unit = li.TaxAmount !== undefined ? exclusive / qty : unit;
      if (li.TaxAmount === undefined) notes.push(`Line "${li.Description ?? li.ItemCode ?? ""}": tax amount not provided, price left tax-inclusive.`);
    }
    let product = li.ItemCode ? (bySku.get(li.ItemCode.toUpperCase()) ?? null) : null;
    const description = (li.Description ?? product?.name ?? li.ItemCode ?? "Recurring service").slice(0, 300);
    if (!product && li.ItemCode && opts?.createProducts !== false) {
      if (!items) {
        const list = await resolved.client.listItems().catch(() => [] as XeroItemRaw[]);
        items = new Map(list.filter((i) => i.Code).map((i) => [i.Code!.toUpperCase(), i]));
      }
      const made = await ensureProductForItemCode(li.ItemCode, { description, unitPrice: unit, frequency: freq.frequency }, items, actorUserId);
      product = { id: made.id, name: made.input.name, pricingModel: made.input.pricingModel, unitCost: made.input.unitCost === null || made.input.unitCost === undefined ? null : String(made.input.unitCost), countsAsManagedDevice: made.input.countsAsManagedDevice };
      bySku.set(li.ItemCode.toUpperCase(), product);
      createdProducts.push(`${li.ItemCode} (${made.input.name}, ${made.input.pricingModel.replace("_", " ")}${made.input.countsAsManagedDevice ? ", compared with NinjaOne" : ""})`);
    }
    lines.push(
      contractLineSchema.parse({
        productId: product?.id ?? "",
        description,
        revenueType: "recurring",
        pricingModel: product?.pricingModel ?? guessPricingModel(description),
        billingFrequency: freq.frequency,
        quantity: qty,
        unitPrice: Math.round(unit * 100) / 100,
        unitCost: product?.unitCost ?? "",
        countsAsManagedDevice: product?.countsAsManagedDevice ?? false,
      }),
    );
  }
  if (createdProducts.length) notes.push(`Catalogue products created from Xero item codes: ${createdProducts.join("; ")}. Check their category, cost and pricing model under Contracts → Service catalogue.`);
  if (!lines.length) return { id: templateId, reference: ref, action: "skipped", reason: "template has no line items" };
  const startDate = xeroDateOnly(r.Schedule?.StartDate) ?? new Date().toISOString().slice(0, 10);
  const endDate = xeroDateOnly(r.Schedule?.EndDate);
  const input = contractSchema.parse({
    companyId: link.localId,
    name: ref ? ref : `Recurring services (Xero)`,
    reference: `XERO-RI-${templateId.slice(0, 8).toUpperCase()}`,
    status: "draft",
    startDate,
    endDate: endDate ?? "",
    renewalDate: endDate ?? "",
    billingFrequency: freq.frequency,
    autoRenew: endDate ? "false" : "true",
    notes: notes.join("\n"),
  });
  const contractId = await createContract(input, lines, actorUserId);
  await createLink({ provider: "xero", entityType: "contract", localId: contractId, externalId: templateId, externalName: ref ?? undefined, externalType: "repeating_invoice", source: "import" }, actorUserId);
  await logActivity({ type: "contract", companyId: link.localId, entityType: "contract", entityId: contractId, title: `Draft contract imported from Xero repeating invoice${ref ? ` "${ref}"` : ""}`, actorUserId, source: "xero" });
  await audit({ actorUserId, action: "xero.repeating_invoice.import", entityType: "contract", entityId: contractId, details: { templateId, reference: ref, lines: lines.length, frequency: freq.frequency } });
  return { id: templateId, reference: ref, action: "created", contractId, productsCreated: createdProducts.length };
}

export async function importAllRepeatingInvoices(actorUserId: string) {
  const resolved = await getXeroClient();
  if (!resolved) throw new ActionError("Xero is not connected.");
  const { rows } = await listXeroRepeatingInvoices();
  const list = await resolved.client.listItems().catch(() => [] as XeroItemRaw[]);
  const items = new Map(list.filter((i) => i.Code).map((i) => [i.Code!.toUpperCase(), i]));
  const results: RepeatingImportResult[] = [];
  for (const r of rows) if (!r.contractId) results.push(await importRepeatingInvoiceAsContract(r.id, actorUserId, { items }));
  return { created: results.filter((r) => r.action === "created").length, productsCreated: results.reduce((a, r) => a + (r.productsCreated ?? 0), 0), skipped: results.filter((r) => r.action === "skipped"), results };
}
