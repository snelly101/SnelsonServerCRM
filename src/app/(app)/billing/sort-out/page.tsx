import Link from "next/link";
import { requirePermission } from "@/lib/session";
import { can } from "@/lib/permissions";
import { getAppSettings } from "@/lib/settings";
import { attentionQueue, ATTENTION_GROUPS, ATTENTION_KINDS, type AttentionGroup, type AttentionKind } from "@/services/attention";
import { listDiscrepancies } from "@/services/ninjaone";
import { xeroConnectionSummary, financeTotals } from "@/services/xero";
import { lastAutomationRun } from "@/services/billing-automation";
import { Card, Stat } from "@/components/ui/page";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { DiscrepancyTable } from "@/app/(app)/devices/discrepancies";
import { fmtDateTime, fmtMoney, fmtRelative } from "@/lib/format";
import { param } from "@/lib/utils";
import { SortOutNav, type SortOutTab } from "@/components/billing/sort-out-nav";
import { PROVIDER_LABELS } from "@/lib/billing-model";

export const metadata = { title: "To sort out" };

const TONE: Record<string, string> = { red: "red", amber: "amber", slate: "slate" };
const GROUP_TAB: Partial<Record<AttentionGroup, SortOutTab>> = { matching: "accounts", quantities: "quantities", prices: "prices", data: "data", invoices: "invoices", renewals: "renewals", supplier: "supplier" };

/**
 * Billing → To sort out: everything a person should decide that is not the
 * month's invoicing itself. Draft and run items live on the Monthly run;
 * services without a charge are matched on the Services to match tab (the
 * same row of pills); informational items are hidden until asked for.
 */
export default async function SortOutPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const me = await requirePermission("finance.read");
  const sp = await searchParams;
  const group = param(sp, "group") as AttentionGroup | undefined;
  const kind = param(sp, "kind") as AttentionKind | undefined;
  const companyId = param(sp, "company");
  const view = param(sp, "view");
  const showInfo = param(sp, "info") === "1";
  const [settings, q, conn, totals, automation, accepted] = await Promise.all([getAppSettings(), attentionQueue(), xeroConnectionSummary(), financeTotals(), lastAutomationRun(), view === "accepted" ? listDiscrepancies({ status: "accepted" }) : Promise.resolve([])]);
  const c = q.currency;
  // The run's own items (drafts to send, charges due) are on the Monthly run; unmatched services have their own tab.
  const here = q.items.filter((i) => ATTENTION_KINDS[i.kind].group !== "drafts" && i.kind !== "unmapped_service");
  const actionable = here.filter((i) => i.severity !== "slate");
  const info = here.filter((i) => i.severity === "slate");
  const unmatched = q.items.filter((i) => i.kind === "unmapped_service").length;
  let items = showInfo || kind ? here : actionable;
  if (group && ATTENTION_GROUPS.some((g) => g.key === group)) items = items.filter((i) => ATTENTION_KINDS[i.kind].group === group);
  if (kind && kind in ATTENTION_KINDS) items = items.filter((i) => i.kind === kind);
  if (companyId) items = items.filter((i) => i.companyId === companyId);
  const customers = [...new Map(here.filter((i) => i.companyId).map((i) => [i.companyId!, i.companyName ?? ""])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const link = (p: Record<string, string | undefined>) => {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries({ group, kind, company: companyId, info: showInfo ? "1" : undefined, ...p })) if (v) u.set(k, v);
    const s = u.toString();
    return `/billing/sort-out${s ? `?${s}` : ""}`;
  };
  const inGroup = (g: AttentionGroup) => actionable.filter((i) => ATTENTION_KINDS[i.kind].group === g).length;
  const counts: Partial<Record<SortOutTab, number>> = { all: actionable.length + unmatched, services: unmatched, accounts: inGroup("matching"), quantities: inGroup("quantities"), prices: inGroup("prices"), data: inGroup("data"), invoices: inGroup("invoices"), renewals: inGroup("renewals"), supplier: inGroup("supplier") };
  const current: SortOutTab = view === "accepted" ? "accepted" : group ? (GROUP_TAB[group] ?? "all") : "all";
  const red = actionable.filter((i) => i.severity === "red").length;
  const waiting = q.workspace.ready + q.workspace.review + q.workspace.blocked;
  return (
    <div className="space-y-4">
      {!conn.configured && <Alert tone="info">Xero is not connected. <Link href="/integrations/xero" className="underline">Connect it</Link> to send drafts and see invoices.</Alert>}
      {conn.demo && <Alert tone="warn" title="Demo data">Invoices, payments and supplier data here are synthetic.</Alert>}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="To sort out" value={actionable.length + unmatched} hint={red ? `${red} affect${red === 1 ? "s" : ""} money now` : "nothing urgent"} tone={red ? "danger" : actionable.length + unmatched ? "warn" : "good"} />
        <Link href="/billing/services"><Stat label="Services to match" value={unmatched} hint={q.workspace.potentialMissed ? `≈ ${fmtMoney(q.workspace.potentialMissed, c)}/month supplier cost` : "nothing possibly missed"} tone={unmatched ? "warn" : "default"} /></Link>
        <Link href="/billing/run"><Stat label="Monthly run" value={fmtMoney(q.workspace.expected, c)} hint={`${waiting} agreement${waiting === 1 ? "" : "s"} waiting · ${q.drafts.total} draft${q.drafts.total === 1 ? "" : "s"} prepared`} /></Link>
        <Link href="/billing/invoices?overdue=1"><Stat label="Overdue in Xero" value={fmtMoney(totals.overdue, c)} hint={`${totals.overdueCount} invoice${totals.overdueCount === 1 ? "" : "s"} · ${fmtMoney(totals.outstanding, c)} outstanding`} tone={totals.overdue > 0 ? "danger" : "default"} /></Link>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <SortOutNav current={current} counts={counts} />
        {customers.length > 1 && view !== "accepted" && (
          <form method="get" className="ml-auto flex items-center gap-1">
            {group && <input type="hidden" name="group" value={group} />}
            {kind && <input type="hidden" name="kind" value={kind} />}
            {showInfo && <input type="hidden" name="info" value="1" />}
            <select name="company" defaultValue={companyId ?? ""} aria-label="Customer" className="input h-9 w-auto rounded-full">
              <option value="">All customers</option>
              {customers.map(([id, name]) => (
                <option key={id} value={id}>{name}</option>
              ))}
            </select>
            <button type="submit" className="ml-1 inline-flex h-9 items-center rounded-full border border-slate-200 bg-surface px-3 text-xs font-medium hover:bg-slate-50">Go</button>
          </form>
        )}
      </div>

      {view === "accepted" ? (
        <Card title={`Accepted exceptions (${accepted.length})`} padded={false}>
          <DiscrepancyTable rows={accepted} canReview={can(me.role, "discrepancy.review")} currency={c} />
          <p className="border-t border-slate-100 px-4 py-2 text-[11px] text-slate-500">Accepted for now with an owner and a review date; each re-opens by itself when the date passes or the gap grows.</p>
        </Card>
      ) : (
        <Card
          title={kind ? ATTENTION_KINDS[kind].label : group ? ATTENTION_GROUPS.find((g) => g.key === group)!.label : "To sort out"}
          padded={false}
          actions={
            <span className="flex items-center gap-3 text-xs">
              {info.length > 0 && !kind && <Link href={link({ info: showInfo ? undefined : "1" })} className="link">{showInfo ? "Hide" : "Show"} {info.length} informational</Link>}
              {(kind || group || companyId) && <Link href="/billing/sort-out" className="link">clear filters</Link>}
            </span>
          }
        >
          {kind && <p className="border-b border-slate-100 px-4 py-2 text-xs text-slate-600">{ATTENTION_KINDS[kind].what}</p>}
          {!group && !kind && !companyId && unmatched > 0 && (
            <p className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-100 bg-amber-50 px-4 py-2 text-sm text-amber-900">
              <span><strong>{unmatched} service{unmatched === 1 ? "" : "s"}</strong> from the integrations {unmatched === 1 ? "is" : "are"} not matched to a charge.</span>
              <Link href="/billing/services" className="font-medium underline">Match them</Link>
            </p>
          )}
          {items.length === 0 ? (
            <div className="p-6 text-center text-sm text-slate-500">
              <div className="font-medium text-slate-700">Nothing to sort out{group || kind || companyId ? " under this filter" : ""}.</div>
              <div className="mt-1">No check has found anything to decide. The month&apos;s invoices are on the <Link href="/billing/run" className="link">Monthly run</Link>.</div>
            </div>
          ) : (
            <table className="tbl">
              <thead>
                <tr>
                  <th>What</th>
                  <th>Customer</th>
                  <th>Detail</th>
                  <th className="text-right">At stake</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {items.map((i, n) => (
                  <tr key={n} className="align-top">
                    <td>
                      <Link href={link({ kind: i.kind, group: undefined })} className="inline-block"><Badge tone={TONE[i.severity]}>{ATTENTION_KINDS[i.kind].label}</Badge></Link>
                      {i.provider && <div className="mt-0.5 text-[11px] text-slate-500">{PROVIDER_LABELS[i.provider]}</div>}
                    </td>
                    <td>{i.companyId ? <Link href={`/companies/${i.companyId}?tab=billing`} className="hover:underline">{i.companyName}</Link> : <span className="text-slate-400">—</span>}</td>
                    <td className="max-w-md">
                      <div className="text-sm">{i.title}</div>
                      {i.detail && <div className="text-xs text-slate-500">{i.detail}</div>}
                    </td>
                    <td className="whitespace-nowrap text-right tabular-nums">{i.amount === null ? "—" : fmtMoney(i.amount, i.currency ?? c)}</td>
                    <td className="text-right"><Link href={i.href} className="text-xs link">Open</Link></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="border-t border-slate-100 px-4 py-2 text-[11px] text-slate-500">
            Red affects money before the next run; amber is a decision to record; grey is information and hidden until asked for. Automation: level {settings.billingAutomationLevel}{automation?.value ? `, last run ${fmtDateTime(automation.value.at, settings)}` : ", never run"} (<Link href="/settings/billing" className="link">settings</Link>) · Xero last fetched {totals.lastFetched ? fmtRelative(totals.lastFetched) : "never"}.
          </p>
        </Card>
      )}
    </div>
  );
}
