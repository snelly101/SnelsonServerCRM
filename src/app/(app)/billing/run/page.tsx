import Link from "next/link";
import { requirePermission } from "@/lib/session";
import { can } from "@/lib/permissions";
import { getAppSettings } from "@/lib/settings";
import { monthlyRun } from "@/services/billing-month";
import { createdDraftsChangedInXero, listInvoiceDrafts, xeroConnectionSummary } from "@/services/xero";
import { Card, Stat } from "@/components/ui/page";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/form";
import { Button } from "@/components/ui/button";
import { fmtDate, fmtDateTime, fmtMoney, fmtRelative } from "@/lib/format";
import { param } from "@/lib/utils";
import { RunList } from "./run-list";

export const metadata = { title: "Monthly run" };

/**
 * Billing → Monthly run: the month on one screen. One row per customer with
 * what is waiting to go to Xero and one status; one button prepares and
 * sends everything ticked. The "sent" view lists what was created in Xero
 * and anything changed there afterwards.
 */
export default async function MonthlyRunPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const me = await requirePermission("invoice.prepare");
  const sp = await searchParams;
  // Old links used ?step=prepare|approve|issued; the first two are this screen now.
  const view = param(sp, "view") === "sent" || param(sp, "step") === "issued" ? "sent" : "run";
  const today = new Date().toISOString().slice(0, 10);
  const raw = param(sp, "asOf");
  const asOf = raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : today;
  const settings = await getAppSettings();
  const c = settings.currency;
  const q = asOf !== today ? `asOf=${asOf}` : "";
  const tabs = (
    <div className="pill-group">
      <Link href={`/billing/run${q ? `?${q}` : ""}`} className={`pill ${view === "run" ? "pill-active" : ""}`}>This month</Link>
      <Link href={`/billing/run?view=sent${q ? `&${q}` : ""}`} className={`pill ${view === "sent" ? "pill-active" : ""}`}>Sent to Xero</Link>
    </div>
  );
  if (view === "sent") {
    return (
      <div className="space-y-4">
        {tabs}
        <IssuedStep settings={settings} />
      </div>
    );
  }
  const [run, conn, changedInXero] = await Promise.all([monthlyRun(asOf, c), xeroConnectionSummary(), createdDraftsChangedInXero()]);
  const month = new Date(asOf + "T00:00:00Z").toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const t = run.totals;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {tabs}
        <form method="get" className="flex items-center gap-2">
          <label htmlFor="asOf" className="text-xs text-slate-500">Run date</label>
          <Input id="asOf" name="asOf" type="date" defaultValue={asOf} className="w-40" />
          <Button type="submit" size="sm" variant="secondary">Recalculate</Button>
        </form>
      </div>
      {!conn.configured && <Alert tone="info">Xero is not connected. Drafts can be prepared here, but nothing can be sent until <Link href="/integrations/xero" className="underline">Xero is connected</Link>.</Alert>}
      {changedInXero.length > 0 && (
        <Alert tone="warn">
          {changedInXero.length} invoice{changedInXero.length === 1 ? " was" : "s were"} changed, voided or deleted in Xero after being sent from here. <Link href="/billing/run?view=sent" className="underline">See which</Link>.
        </Alert>
      )}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label={`${month} to send`} value={fmtMoney(t.toSend, c)} hint={`${t.ready + t.changed + t.blocked} customer${t.ready + t.changed + t.blocked === 1 ? "" : "s"} waiting`} />
        <Stat label="Ready" value={t.ready} hint={t.ready ? `${fmtMoney(t.readyNet, c)} · same as last time` : "same as last time"} tone={t.ready ? "good" : "default"} />
        <Stat label="Changed" value={t.changed} hint="look, then tick" tone={t.changed ? "warn" : "default"} />
        <Stat label="Blocked" value={t.blocked} hint="no Xero contact link" tone={t.blocked ? "danger" : "default"} />
        <Stat label="Already in Xero" value={t.sent} hint={`${t.none} with nothing due`} />
      </div>
      <Card padded={false} title={`Waiting to go to Xero on ${fmtDate(asOf, settings)}`}>
        <div className="p-3">
          <RunList key={asOf} asOf={asOf} customers={run.customers} currency={c} settings={{ currency: settings.currency, dateFormat: settings.dateFormat, timezone: settings.timezone }} canSend={can(me.role, "invoice.approve")} xeroConfigured={conn.configured} />
        </div>
      </Card>
      <p className="text-xs text-slate-500">
        <strong>Ready</strong>: the same lines and amount as the last invoice; ticked for you. <strong>Changed</strong>: the amount or lines differ, it is a first invoice, or it carries a one-off or a missed period; the reasons are listed, tick it once they look right. <strong>Blocked</strong>: the customer has no Xero contact link yet. <strong>Send to Xero</strong> prepares what is due and creates each invoice in Xero as a draft; you approve and send from Xero as usual. A period that has been drafted is never proposed again, so the screen is safe to come back to.
        {run.summary.unmappedServices > 0 && (
          <>
            {" "}
            <Link href="/billing/services" className="link">
              {run.summary.unmappedServices} service{run.summary.unmappedServices === 1 ? " is" : "s are"} not matched to a charge
            </Link>
            ; that never holds an invoice back.
          </>
        )}
      </p>
    </div>
  );
}

async function IssuedStep({ settings }: { settings: { currency: string; dateFormat: string; timezone: string } }) {
  const [all, changed] = await Promise.all([listInvoiceDrafts("created"), createdDraftsChangedInXero()]);
  const recent = all.slice(0, 50);
  return (
    <>
      {changed.length > 0 && (
        <Card title={`Changed in Xero after approval (${changed.length})`} padded={false}>
          <table className="tbl">
            <thead>
              <tr>
                <th>Reference</th>
                <th>Company</th>
                <th>Xero invoice</th>
                <th className="text-right">Approved net</th>
                <th className="text-right">In Xero now</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {changed.map((d) => (
                <tr key={d.id}>
                  <td><Link href={`/billing/drafts/${d.id}`} className="font-medium link">{d.reference}</Link></td>
                  <td><Link href={`/companies/${d.companyId}`} className="hover:underline">{d.companyName}</Link></td>
                  <td className="text-xs text-slate-600">{d.xeroInvoiceNumber ?? "—"}</td>
                  <td className="text-right tabular-nums">{fmtMoney(d.diff!.approvedSubTotal, d.currencyCode)}</td>
                  <td className="text-right tabular-nums">{d.diff!.xeroSubTotal === null ? "—" : fmtMoney(d.diff!.xeroSubTotal, d.currencyCode)}</td>
                  <td><Badge tone={d.diff!.status === "VOIDED" || d.diff!.status === "DELETED" ? "red" : "amber"}>{d.diff!.status.toLowerCase()}</Badge></td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="px-4 py-2 text-[11px] text-slate-500">The CRM keeps the approved version for comparison; Xero&apos;s invoice is what the customer receives.</p>
        </Card>
      )}
      <Card title={`Created in Xero (latest ${recent.length})`} padded={false}>
        {recent.length === 0 ? (
          <p className="p-4 text-sm text-slate-500">Nothing has been created in Xero from the CRM yet.</p>
        ) : (
          <table className="tbl">
            <thead>
              <tr>
                <th>Reference</th>
                <th>Company</th>
                <th>Xero invoice</th>
                <th className="text-right">Net</th>
                <th>Created</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {recent.map((d) => (
                <tr key={d.id}>
                  <td><Link href={`/billing/drafts/${d.id}`} className="font-medium link">{d.reference}</Link></td>
                  <td><Link href={`/companies/${d.companyId}`} className="hover:underline">{d.companyName}</Link></td>
                  <td className="text-xs text-slate-600">{d.xeroInvoiceNumber ?? d.xeroInvoiceId ?? "—"}</td>
                  <td className="text-right tabular-nums">{fmtMoney(d.subTotal, d.currencyCode)}</td>
                  <td className="text-xs text-slate-500" title={d.createdInXeroAt ? fmtDateTime(d.createdInXeroAt, settings) : ""}>{d.createdInXeroAt ? fmtRelative(d.createdInXeroAt) : "—"}</td>
                  <td className="text-right"><Link href={`/billing/drafts/${d.id}/schedule`} className="text-xs link">Customer schedule</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="px-4 py-2 text-[11px] text-slate-500">Approve and send from Xero. Payments and status flow back through the hourly sync and webhooks into <Link href="/billing/invoices" className="link">Invoices</Link>.</p>
      </Card>
    </>
  );
}
