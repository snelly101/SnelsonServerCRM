import { audit } from "@/lib/audit";
import { ActionError } from "@/lib/action-result";
import type { MonthlyRun, RunCustomer, RunStatus } from "@/lib/billing-run-model";
import { billingWorkspace } from "./billing-workspace";
import { runBillingRun } from "./billing-run";
import { reviewPendingDrafts } from "./draft-review";
import { approveAndCreateInvoice, listInvoiceDrafts } from "./xero";

/**
 * The month on one screen: one row per customer with everything that is
 * waiting to go to Xero for them (agreements due and not yet drafted, and
 * drafts prepared but not yet sent), and one status:
 *
 *   ready    same lines and amount as last time; sent with one click
 *   changed  something differs from the last invoice (or it is the first):
 *            the reasons are listed, tick it once they look right
 *   blocked  cannot go to Xero yet (no Xero contact link)
 *   sent     nothing waiting; this period's invoice is already in Xero
 *   none     nothing due
 *
 * This replaces the two separate ratings (ready / review / blocked before
 * preparing, unchanged / exception before approving) with one. Housekeeping
 * for the customer is shown as notes and never changes the status.
 */
export { RUN_STATUS_LABELS, type MonthlyRun, type RunCustomer, type RunPiece, type RunStatus } from "@/lib/billing-run-model";

const round2 = (n: number) => Math.round(n * 100) / 100;
const ORDER: Record<RunStatus, number> = { changed: 0, ready: 1, blocked: 2, sent: 3, none: 4 };

export async function monthlyRun(asOf: string, currency: string): Promise<MonthlyRun> {
  const [workspace, pending, created] = await Promise.all([billingWorkspace(asOf, currency), reviewPendingDrafts(currency), listInvoiceDrafts("created")]);
  const byCompany = new Map<string, RunCustomer>();
  const row = (companyId: string, companyName: string) => {
    let r = byCompany.get(companyId);
    if (!r) {
      r = { companyId, companyName, status: "none", xeroLinked: true, net: 0, previousNet: null, delta: null, contractIds: [], draftIds: [], pieces: [], notes: [], blockers: [], sent: [], nothing: [] };
      byCompany.set(companyId, r);
    }
    return r;
  };

  for (const w of workspace.rows) {
    const r = row(w.companyId, w.companyName);
    if (w.status === "nothing") {
      r.nothing.push({ contractId: w.contractId, contractName: w.contractName, reason: w.skipReason ?? "nothing due", draftId: w.existingDraft?.id ?? null });
      continue;
    }
    if (!w.xeroLinked) r.xeroLinked = false;
    r.contractIds.push(w.contractId);
    for (const n of w.notes) if (!r.notes.includes(n)) r.notes.push(n);
    for (const b of w.blockers) if (!r.blockers.includes(b)) r.blockers.push(b);
    r.pieces.push({
      key: `due:${w.contractId}`,
      kind: "due",
      label: w.contractName,
      href: `/contracts/${w.contractId}`,
      period: w.period ? { start: w.period.periodStart, end: w.period.periodEnd } : null,
      net: w.net,
      previousNet: w.previous?.net ?? null,
      previousHref: w.previous ? `/billing/drafts/${w.previous.draftId}` : null,
      delta: w.delta,
      changed: w.attention.length > 0,
      reasons: w.reasons,
      flags: w.attention.filter((a) => !a.includes("against the previous invoice") && !(a.startsWith("First invoice") && w.reasons.some((x) => x.startsWith("First invoice")))),
      lines: w.lines.map((l) => ({ description: l.description, amount: round2(l.quantity * l.unitAmount) })),
    });
  }

  for (const d of pending) {
    const r = row(d.companyId, d.companyName);
    if (!d.xeroLinked) {
      r.xeroLinked = false;
      if (!r.blockers.includes("Company not linked to a Xero contact")) r.blockers.push("Company not linked to a Xero contact");
    }
    r.draftIds.push(d.id);
    r.pieces.push({
      key: `draft:${d.id}`,
      kind: "draft",
      label: `Draft ${d.reference}`,
      href: `/billing/drafts/${d.id}`,
      period: d.periodStart && d.periodEnd ? { start: d.periodStart, end: d.periodEnd } : null,
      net: round2(Number(d.subTotal)),
      previousNet: d.previous?.net ?? null,
      previousHref: d.previous ? `/billing/drafts/${d.previous.draftId}` : null,
      delta: d.delta,
      changed: d.verdict !== "unchanged",
      reasons: d.reasons,
      flags: d.flags.filter((f) => f !== "Company not linked to a Xero contact" && !(f.startsWith("First invoice") && d.reasons.some((x) => x.startsWith("First invoice")))),
      lines: d.lines.map((l) => ({ description: l.description, amount: round2(l.quantity * l.unitAmount) })),
    });
  }

  // Already in Xero for the period the run date falls in (or, for drafts without a period, dated in the run month).
  for (const d of created) {
    const inPeriod = d.periodStart && d.periodEnd ? d.periodStart <= asOf && asOf <= d.periodEnd : d.invoiceDate.slice(0, 7) === asOf.slice(0, 7);
    if (!inPeriod) continue;
    row(d.companyId, d.companyName).sent.push({ draftId: d.id, reference: d.reference, net: round2(Number(d.subTotal)), xeroInvoiceNumber: d.xeroInvoiceNumber });
  }

  const customers = [...byCompany.values()];
  for (const r of customers) {
    r.net = round2(r.pieces.reduce((a, p) => a + p.net, 0));
    const known = r.pieces.filter((p) => p.previousNet !== null);
    r.previousNet = known.length ? round2(known.reduce((a, p) => a + (p.previousNet ?? 0), 0)) : null;
    r.delta = r.pieces.length && known.length === r.pieces.length ? round2(r.net - (r.previousNet ?? 0)) : null;
    r.status = !r.pieces.length ? (r.sent.length ? "sent" : "none") : !r.xeroLinked ? "blocked" : r.pieces.some((p) => p.changed) ? "changed" : "ready";
  }
  customers.sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.companyName.localeCompare(b.companyName));
  const count = (s: RunStatus) => customers.filter((c) => c.status === s).length;
  return {
    asOf,
    customers,
    totals: { toSend: round2(customers.filter((c) => c.pieces.length).reduce((a, c) => a + c.net, 0)), ready: count("ready"), changed: count("changed"), blocked: count("blocked"), sent: count("sent"), none: count("none"), readyNet: round2(customers.filter((c) => c.status === "ready").reduce((a, c) => a + c.net, 0)) },
    summary: workspace.summary,
  };
}

export type SendRunInput = {
  asOf: string;
  invoiceDate?: string | null;
  /** One draft per customer where several agreements are due. */
  consolidate?: boolean;
  /** Agreements due, to prepare. */
  contractIds: string[];
  /** Drafts already prepared, to send as they are. */
  draftIds: string[];
  /** False prepares the drafts and stops, for a person to edit before sending. */
  send: boolean;
};

export type SendRunResult = {
  asOf: string;
  invoiceDate: string;
  prepared: { draftId: string; companyName: string; contractName: string; net: number }[];
  sent: { draftId: string; reference: string; companyName: string; net: number; invoiceId: string }[];
  notSent: { draftId: string; reference: string; companyName: string; reason: string }[];
  skipped: { contractName: string; reason: string }[];
};

/**
 * Prepares the chosen agreements and, when `send` is set, creates every
 * resulting draft (and the chosen drafts that were already prepared) in Xero
 * as a draft invoice, one after another through the normal single-draft
 * path. The person ticked these rows, so a changed amount does not stop one;
 * what does is what would make the invoice wrong or impossible: no Xero
 * link, the contract changed since the draft was prepared, no lines, or an
 * approval already in progress. A failure on one never affects the others.
 */
export async function sendMonthlyRun(input: SendRunInput, actorUserId: string | null, currency: string): Promise<SendRunResult> {
  if (!input.contractIds.length && !input.draftIds.length) throw new ActionError("Tick at least one customer.");
  const run = input.contractIds.length ? await runBillingRun(input.asOf, input.contractIds, actorUserId, { consolidate: input.consolidate, invoiceDate: input.invoiceDate }) : { asOf: input.asOf, invoiceDate: input.invoiceDate || input.asOf, created: [], skipped: [] };
  const out: SendRunResult = { asOf: input.asOf, invoiceDate: run.invoiceDate, prepared: run.created.map((c) => ({ draftId: c.draftId, companyName: c.companyName, contractName: c.contractName, net: c.net })), sent: [], notSent: [], skipped: run.skipped.map((s) => ({ contractName: s.contractName, reason: s.reason })) };
  if (!input.send) return out;
  const ids = [...new Set([...run.created.map((c) => c.draftId), ...input.draftIds])];
  const reviewed = new Map((await reviewPendingDrafts(currency)).map((d) => [d.id, d]));
  for (const id of ids) {
    const d = reviewed.get(id);
    if (!d) {
      out.notSent.push({ draftId: id, reference: id.slice(0, 8), companyName: "", reason: "No longer waiting to be sent" });
      continue;
    }
    const stop = !d.xeroLinked ? "Company not linked to a Xero contact" : d.stale ? "The contract changed after this draft was prepared; re-prepare it" : !d.lines.length ? "No lines" : d.status === "approved" ? "Already being sent" : null;
    if (stop) {
      out.notSent.push({ draftId: d.id, reference: d.reference, companyName: d.companyName, reason: stop });
      continue;
    }
    try {
      const r = await approveAndCreateInvoice(d.id, actorUserId);
      out.sent.push({ draftId: d.id, reference: d.reference, companyName: d.companyName, net: round2(Number(d.subTotal)), invoiceId: r.invoiceId });
    } catch (err) {
      out.notSent.push({ draftId: d.id, reference: d.reference, companyName: d.companyName, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  await audit({ actorUserId, action: "billing.run.send", entityType: "invoice_draft", entityId: input.asOf, details: { asOf: input.asOf, invoiceDate: out.invoiceDate, prepared: out.prepared.length, sent: out.sent.length, notSent: out.notSent.length, references: out.sent.map((s) => s.reference) } });
  return out;
}
