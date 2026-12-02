import { describe, expect, it, beforeAll } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { billingDiscrepancies, contractLines, invoiceDrafts } from "@/db/schema";
import { createCompany } from "@/services/companies";
import { companySchema } from "@/lib/validation";
import { createContract, updateContract } from "@/services/contracts";
import { contractSchema } from "@/lib/validation-sales";
import { createLink, setConnectionConfig } from "@/services/integrations";
import { approveAndCreateInvoice, prepareInvoiceDraft } from "@/services/xero";
import { billingWorkspace } from "@/services/billing-workspace";
import { monthlyRun, sendMonthlyRun } from "@/services/billing-month";
import { makeUser } from "./helpers";

let admin: { id: string };
const lines = (q: number) => [{ id: null, productId: null, siteId: null, description: "Users", revenueType: "recurring", pricingModel: "per_user", billingFrequency: "monthly", quantity: q, unitPrice: 40, unitCost: null, countsAsManagedDevice: false }] as Parameters<typeof createContract>[1];
const contract = (companyId: string, name: string) => contractSchema.parse({ companyId, name, startDate: "2026-01-01", status: "active", billingFrequency: "monthly" });
const customer = async (name: string, link = true) => {
  const id = await createCompany(companySchema.parse({ name, status: "customer", website: `${name.toLowerCase().replace(/[^a-z]+/g, "-")}.example` }), admin.id);
  if (link) await createLink({ provider: "xero", entityType: "company", localId: id, externalId: `contact-${id}`, externalName: name }, admin.id);
  return id;
};
/** A September invoice already in Xero, so October has something to compare with. */
const september = async (companyId: string, contractId: string) => approveAndCreateInvoice(await prepareInvoiceDraft({ companyId, contractId, periodStart: "2026-09-01", periodEnd: "2026-09-30" }, admin.id), admin.id);

beforeAll(async () => {
  process.env.DEMO_MODE = "true";
  admin = await makeUser("admin", "month admin");
  await setConnectionConfig("xero", { defaultAccountCode: "200", defaultTaxType: "OUTPUT2", dueDays: 30 }, admin.id);
});

describe("the monthly run on one screen", () => {
  it("gives each customer one status, keeps housekeeping out of it, and sends ready and ticked rows to Xero in one step", async () => {
    const steady = await customer("Month Steady Ltd");
    const growing = await customer("Month Growing Ltd");
    const unlinked = await customer("Month Unlinked Ltd", false);
    const two = await customer("Month Two Agreements Ltd");
    const steadyId = await createContract(contract(steady, "Steady MSA"), lines(10), admin.id);
    const growingId = await createContract(contract(growing, "Growing MSA"), lines(10), admin.id);
    await createContract(contract(unlinked, "Unlinked MSA"), lines(5), admin.id);
    const twoA = await createContract(contract(two, "Support"), lines(3), admin.id);
    const twoB = await createContract(contract(two, "Hosting"), lines(1), admin.id);
    for (const [c, k] of [[steady, steadyId], [growing, growingId], [two, twoA], [two, twoB]] as const) await september(c, k);
    await updateContract(growingId, contract(growing, "Growing MSA"), lines(12), admin.id, { quantityEffectiveFrom: "2026-10-01", changeReason: "Two new starters" });
    // Housekeeping against the steady customer: an open count difference. It must not hold the invoice back.
    const [steadyLine] = await db.select().from(contractLines).where(eq(contractLines.contractId, steadyId));
    await db.insert(billingDiscrepancies).values({ source: "ninjaone", companyId: steady, contractId: steadyId, contractLineId: steadyLine.id, lineDescription: "Users", contractedQty: "10", observedQty: 11, difference: "1", unitPrice: "40", basis: {} as never });

    const ws = (await billingWorkspace("2026-10-05", "GBP")).rows.find((r) => r.contractId === steadyId)!;
    expect(ws).toMatchObject({ status: "ready", attention: [] });
    expect(ws.notes).toEqual(["1 open licence/device count difference (≈ £40.00 unbilled per period)"]);

    const run = await monthlyRun("2026-10-05", "GBP");
    const of = (id: string) => run.customers.find((c) => c.companyId === id)!;
    expect(of(steady)).toMatchObject({ status: "ready", net: 400, previousNet: 400, delta: 0, contractIds: [steadyId], draftIds: [] });
    expect(of(steady).notes).toHaveLength(1);
    expect(of(growing)).toMatchObject({ status: "changed", net: 480, previousNet: 400, delta: 80 });
    expect(of(growing).pieces[0].reasons.join(" ")).toMatch(/Users/);
    expect(of(unlinked)).toMatchObject({ status: "blocked", xeroLinked: false });
    expect(of(unlinked).blockers).toEqual(["Company not linked to a Xero contact"]);
    // Two agreements, one row, one amount.
    expect(of(two)).toMatchObject({ status: "ready", net: 160, previousNet: 160 });
    expect(of(two).contractIds.sort()).toEqual([twoA, twoB].sort());
    // Changed first, then ready, then blocked.
    const order = run.customers.filter((c) => [steady, growing, unlinked, two].includes(c.companyId)).map((c) => c.status);
    expect(order).toEqual(["changed", "ready", "ready", "blocked"]);

    // Prepare only: the growing customer's draft is created and waits; the row still reads changed, now carrying a draft.
    const prepared = await sendMonthlyRun({ asOf: "2026-10-05", invoiceDate: "2026-10-01", consolidate: true, contractIds: of(growing).contractIds, draftIds: [], send: false }, admin.id, "GBP");
    expect(prepared).toMatchObject({ sent: [], notSent: [] });
    expect(prepared.prepared).toHaveLength(1);
    const mid = (await monthlyRun("2026-10-05", "GBP")).customers.find((c) => c.companyId === growing)!;
    expect(mid).toMatchObject({ status: "changed", contractIds: [], draftIds: [prepared.prepared[0].draftId], net: 480 });

    // One click: the two ready customers are prepared and created in Xero as drafts; the ticked draft goes with them.
    const sent = await sendMonthlyRun({ asOf: "2026-10-05", invoiceDate: "2026-10-01", consolidate: true, contractIds: [...of(steady).contractIds, ...of(two).contractIds], draftIds: mid.draftIds, send: true }, admin.id, "GBP");
    expect(sent.notSent).toEqual([]);
    expect(sent.sent.map((s) => s.companyName).sort()).toEqual(["Month Growing Ltd", "Month Steady Ltd", "Month Two Agreements Ltd"]);
    expect(sent.sent.find((s) => s.companyName === "Month Two Agreements Ltd")!.net).toBe(160); // one consolidated invoice
    const rows = await db.select().from(invoiceDrafts).where(eq(invoiceDrafts.companyId, steady));
    expect(rows.find((d) => d.periodStart === "2026-10-01")).toMatchObject({ status: "created", invoiceDate: "2026-10-01" });

    const after = await monthlyRun("2026-10-05", "GBP");
    for (const id of [steady, growing, two]) expect(after.customers.find((c) => c.companyId === id)).toMatchObject({ status: "sent", pieces: [] });
    expect(after.customers.find((c) => c.companyId === two)!.sent).toHaveLength(1);
    expect(after.customers.find((c) => c.companyId === unlinked)!.status).toBe("blocked");
    // Nothing left to tick for them: sending again prepares nothing.
    const again = await sendMonthlyRun({ asOf: "2026-10-05", contractIds: [steadyId], draftIds: [], send: true }, admin.id, "GBP");
    expect(again.sent).toEqual([]);
    expect(again.skipped).toHaveLength(1);
    await expect(sendMonthlyRun({ asOf: "2026-10-05", contractIds: [], draftIds: [], send: true }, admin.id, "GBP")).rejects.toThrow(/Tick at least one/);
  });

  it("does not send a draft that cannot be right: no Xero link, or the contract changed after it was prepared", async () => {
    const co = await customer("Month Stale Ltd");
    const id = await createContract(contract(co, "Stale MSA"), lines(4), admin.id);
    const draftId = await prepareInvoiceDraft({ companyId: co, contractId: id, periodStart: "2026-10-01", periodEnd: "2026-10-31" }, admin.id);
    await new Promise((r) => setTimeout(r, 15));
    await updateContract(id, contract(co, "Stale MSA"), lines(6), admin.id, { quantityEffectiveFrom: "2026-10-01" });
    const r = await sendMonthlyRun({ asOf: "2026-10-05", contractIds: [], draftIds: [draftId], send: true }, admin.id, "GBP");
    expect(r.sent).toEqual([]);
    expect(r.notSent).toEqual([expect.objectContaining({ draftId, reason: expect.stringMatching(/changed after this draft was prepared/) })]);
    expect((await db.select().from(invoiceDrafts).where(eq(invoiceDrafts.id, draftId)))[0].status).toBe("draft");
  });
});
