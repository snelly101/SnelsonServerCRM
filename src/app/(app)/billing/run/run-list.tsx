"use client";

import Link from "next/link";
import { Fragment, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, ChevronDown, ChevronRight, FileText, Send } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox, Input } from "@/components/ui/form";
import { sendMonthlyRunAction } from "@/actions/billing";
import { fmtDate, fmtMoney, type DisplaySettings } from "@/lib/format";
import { RUN_STATUS_LABELS, type RunCustomer, type RunStatus } from "@/lib/billing-run-model";
import type { SendRunResult } from "@/services/billing-month";

const TONE: Record<RunStatus, string> = { ready: "green", changed: "amber", blocked: "red", sent: "blue", none: "slate" };

/**
 * The monthly run as one list: one row per customer with what is waiting to
 * go to Xero and one status. Ready rows start ticked; changed rows show why
 * and are ticked by the person once they look right. One button prepares
 * and sends everything ticked; "prepare only" stops at CRM drafts for
 * anything that needs its lines edited first.
 */
export function RunList({ asOf, customers, currency, settings, canSend, xeroConfigured }: { asOf: string; customers: RunCustomer[]; currency: string; settings: DisplaySettings; canSend: boolean; xeroConfigured: boolean }) {
  const waiting = useMemo(() => customers.filter((c) => c.pieces.length > 0), [customers]);
  const sent = customers.filter((c) => c.status === "sent");
  const none = customers.filter((c) => c.status === "none");
  const selectable = waiting.filter((c) => c.status !== "blocked");
  const [ticked, setTicked] = useState<Set<string>>(() => new Set(waiting.filter((c) => c.status === "ready").map((c) => c.companyId)));
  const [open, setOpen] = useState<Set<string>>(() => new Set(waiting.filter((c) => c.status === "changed").map((c) => c.companyId)));
  const [invoiceDate, setInvoiceDate] = useState(asOf);
  const [consolidate, setConsolidate] = useState(true);
  const [result, setResult] = useState<SendRunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [mode, setMode] = useState<"send" | "prepare">("send");
  const router = useRouter();
  const chosen = selectable.filter((c) => ticked.has(c.companyId));
  const total = chosen.reduce((a, c) => a + c.net, 0);
  const flip = (set: (f: (s: Set<string>) => Set<string>) => void, id: string) =>
    set((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const run = (send: boolean) => {
    setMode(send ? "send" : "prepare");
    setError(null);
    start(async () => {
      const r = await sendMonthlyRunAction({ asOf, invoiceDate, consolidate, contractIds: chosen.flatMap((c) => c.contractIds), draftIds: send ? chosen.flatMap((c) => c.draftIds) : [], send });
      if (!r.ok) return setError(r.error);
      setResult(r.data);
      setTicked(new Set());
      router.refresh();
    });
  };

  return (
    <div className="space-y-3">
      {result && (
        <Alert tone={result.notSent.length ? "warn" : "success"} title={result.sent.length ? `${result.sent.length} invoice${result.sent.length === 1 ? "" : "s"} created in Xero as draft${result.sent.length === 1 ? "" : "s"}, dated ${fmtDate(result.invoiceDate, settings)}` : `${result.prepared.length} draft${result.prepared.length === 1 ? "" : "s"} prepared, dated ${fmtDate(result.invoiceDate, settings)}`}>
          {result.sent.length > 0 && (
            <ul className="mt-1 space-y-0.5 text-xs">
              {result.sent.map((s) => (
                <li key={s.draftId}>
                  <Link href={`/billing/drafts/${s.draftId}`} className="link">
                    {s.reference}
                  </Link>{" "}
                  · {s.companyName} · {fmtMoney(s.net, currency)}
                </li>
              ))}
            </ul>
          )}
          {result.sent.length === 0 && result.prepared.length > 0 && (
            <ul className="mt-1 space-y-0.5 text-xs">
              {result.prepared.map((p) => (
                <li key={p.draftId}>
                  <Link href={`/billing/drafts/${p.draftId}`} className="link">
                    Review {p.contractName}
                  </Link>{" "}
                  · {p.companyName} · {fmtMoney(p.net, currency)}
                </li>
              ))}
            </ul>
          )}
          {(result.notSent.length > 0 || result.skipped.length > 0) && (
            <ul className="mt-2 list-disc space-y-0.5 pl-4 text-xs">
              {result.notSent.map((n) => (
                <li key={n.draftId}>
                  <Link href={`/billing/drafts/${n.draftId}`} className="link">
                    {n.reference}
                  </Link>{" "}
                  {n.companyName && <>· {n.companyName} </>}not sent: {n.reason}
                </li>
              ))}
              {result.skipped.map((s, i) => (
                <li key={i}>
                  {s.contractName}: {s.reason}
                </li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-xs">Approve and send them from Xero as usual. Nothing is authorised or emailed from the CRM.</p>
        </Alert>
      )}
      {error && <Alert tone="error">{error}</Alert>}

      {waiting.length === 0 ? (
        <p className="flex items-center gap-2 rounded-lg border border-slate-200 bg-surface px-4 py-6 text-sm text-slate-600">
          <CheckCircle2 className="h-4 w-4 text-green-600" /> Nothing is waiting to go to Xero for this date.
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
            <label className="flex flex-col gap-1 text-xs text-slate-600" htmlFor="run-invoice-date">
              Invoice date
              <Input id="run-invoice-date" type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} required className="w-40" />
            </label>
            <Checkbox label="One invoice per customer" checked={consolidate} onChange={(e) => setConsolidate(e.target.checked)} className="pb-2 text-xs" />
            <span className="ml-auto flex flex-wrap items-center gap-2 pb-0.5">
              <span className="text-xs text-slate-600">
                {chosen.length} ticked · <span className="font-medium tabular-nums text-slate-900">{fmtMoney(total, currency)}</span>
              </span>
              <Button variant="secondary" size="sm" disabled={chosen.every((c) => c.contractIds.length === 0) || !invoiceDate} loading={pending && mode === "prepare"} onClick={() => run(false)} title="Create CRM drafts and stop, to edit lines before sending">
                <FileText className="h-3.5 w-3.5" /> Prepare only
              </Button>
              {canSend && (
                <Button size="sm" disabled={chosen.length === 0 || !invoiceDate || !xeroConfigured} loading={pending && mode === "send"} onClick={() => run(true)} title={xeroConfigured ? "Prepare what is due and create each invoice in Xero as a draft" : "Connect Xero first"}>
                  <Send className="h-3.5 w-3.5" /> Send {chosen.length || ""} to Xero
                </Button>
              )}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="tbl">
              <thead>
                <tr>
                  <th className="w-8">
                    <input type="checkbox" aria-label="Tick every customer that can be sent" checked={selectable.length > 0 && selectable.every((c) => ticked.has(c.companyId))} onChange={(e) => setTicked(e.target.checked ? new Set(selectable.map((c) => c.companyId)) : new Set())} className="h-4 w-4 rounded border-slate-300" />
                  </th>
                  <th>Customer</th>
                  <th className="text-right">To send</th>
                  <th className="text-right">Last time</th>
                  <th>Change</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {waiting.map((c) => {
                  const isOpen = open.has(c.companyId);
                  const reasons = c.pieces.flatMap((p) => [...p.reasons.filter((r) => r !== "Same lines and quantities as the previous invoice"), ...p.flags].map((r) => (c.pieces.length > 1 ? `${p.label}: ${r}` : r)));
                  return (
                    <Fragment key={c.companyId}>
                      <tr className={c.status === "blocked" ? "bg-red-50/40" : ticked.has(c.companyId) ? "bg-brand-50/30" : ""}>
                        <td className="align-top">
                          <input type="checkbox" aria-label={`Include ${c.companyName}`} disabled={c.status === "blocked"} checked={c.status !== "blocked" && ticked.has(c.companyId)} onChange={() => flip(setTicked, c.companyId)} className="h-4 w-4 rounded border-slate-300" />
                        </td>
                        <td className="align-top">
                          <button type="button" className="flex items-center gap-1 text-left font-medium text-slate-900 hover:underline" onClick={() => flip(setOpen, c.companyId)} aria-expanded={isOpen}>
                            {isOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />}
                            {c.companyName}
                          </button>
                          <div className="pl-[18px] text-xs text-slate-500">{c.pieces.map((p) => p.label).join(" · ")}</div>
                        </td>
                        <td className="align-top text-right tabular-nums">{fmtMoney(c.net, currency)}</td>
                        <td className="align-top text-right text-xs tabular-nums text-slate-600">{c.previousNet === null ? "—" : fmtMoney(c.previousNet, currency)}</td>
                        <td className="align-top text-xs">
                          <span className={c.delta === null ? "text-slate-600" : Math.abs(c.delta) < 0.01 ? "text-green-700" : "text-amber-700"}>{c.delta === null ? (c.previousNet === null ? "first invoice" : "new this time") : Math.abs(c.delta) < 0.01 ? "same as last time" : `${c.delta > 0 ? "+" : "−"}${fmtMoney(Math.abs(c.delta), currency)}`}</span>
                          {c.status === "changed" && reasons.length > 0 && !isOpen && <div className="text-slate-500">{reasons[0]}{reasons.length > 1 ? ` (+${reasons.length - 1} more)` : ""}</div>}
                          {c.blockers.map((b) => (
                            <div key={b} className="text-red-700">
                              {b} ·{" "}
                              <Link href="/integrations/xero" className="underline">
                                link it
                              </Link>
                            </div>
                          ))}
                        </td>
                        <td className="align-top">
                          <Badge tone={TONE[c.status]}>{RUN_STATUS_LABELS[c.status]}</Badge>
                        </td>
                      </tr>
                      {isOpen && (
                        <tr className="bg-slate-50/60">
                          <td />
                          <td colSpan={5} className="pb-3 pt-1">
                            <div className="grid gap-3 text-xs md:grid-cols-2">
                              {c.pieces.map((p) => (
                                <div key={p.key} className="rounded-lg border border-slate-200 bg-surface p-3">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <Link href={p.href} className="font-semibold text-slate-800 hover:underline">
                                      {p.label}
                                    </Link>
                                    <span className="tabular-nums">
                                      {fmtMoney(p.net, currency)}
                                      {p.previousNet !== null && (
                                        <span className="ml-1 text-slate-500">
                                          (was{" "}
                                          {p.previousHref ? (
                                            <Link href={p.previousHref} className="hover:underline">
                                              {fmtMoney(p.previousNet, currency)}
                                            </Link>
                                          ) : (
                                            fmtMoney(p.previousNet, currency)
                                          )}
                                          )
                                        </span>
                                      )}
                                    </span>
                                  </div>
                                  {p.period && (
                                    <div className="text-slate-500">
                                      {fmtDate(p.period.start, settings)} – {fmtDate(p.period.end, settings)}
                                      {p.kind === "draft" && " · prepared, not yet in Xero"}
                                    </div>
                                  )}
                                  {(p.reasons.length > 0 || p.flags.length > 0) && (
                                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-slate-700">
                                      {[...p.reasons, ...p.flags].map((r, i) => (
                                        <li key={i} className={p.changed && r !== "Same lines and quantities as the previous invoice" ? "text-amber-800" : ""}>
                                          {r}
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                  <ul className="mt-2 space-y-0.5 border-t border-slate-100 pt-2">
                                    {p.lines.map((l, i) => (
                                      <li key={i} className="flex justify-between gap-3">
                                        <span className="min-w-0 truncate" title={l.description}>
                                          {l.description}
                                        </span>
                                        <span className="shrink-0 tabular-nums">{fmtMoney(l.amount, currency)}</span>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              ))}
                            </div>
                            {c.notes.length > 0 && (
                              <p className="mt-2 text-[11px] text-slate-500">
                                Not part of this invoice, to sort out when convenient: {c.notes.join("; ")}.{" "}
                                <Link href={`/companies/${c.companyId}?tab=billing`} className="link">
                                  Open the customer
                                </Link>
                              </p>
                            )}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {sent.length > 0 && (
        <details className="card">
          <summary className="cursor-pointer select-none px-4 py-2.5 text-sm font-medium text-slate-800">
            Already in Xero for this period <span className="font-normal text-slate-500">({sent.length})</span>
          </summary>
          <ul className="divide-y divide-slate-100 border-t border-slate-200 text-sm">
            {sent.map((c) => (
              <li key={c.companyId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
                <Link href={`/companies/${c.companyId}?tab=billing`} className="hover:underline">
                  {c.companyName}
                </Link>
                <span className="text-xs text-slate-600">
                  {c.sent.map((s) => (
                    <Link key={s.draftId} href={`/billing/drafts/${s.draftId}`} className="ml-3 link">
                      {s.xeroInvoiceNumber ?? s.reference} · {fmtMoney(s.net, currency)}
                    </Link>
                  ))}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {none.length > 0 && (
        <details className="card">
          <summary className="cursor-pointer select-none px-4 py-2.5 text-sm font-medium text-slate-800">
            Nothing due <span className="font-normal text-slate-500">({none.length})</span>
          </summary>
          <ul className="divide-y divide-slate-100 border-t border-slate-200 text-sm">
            {none.map((c) => (
              <li key={c.companyId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
                <Link href={`/companies/${c.companyId}?tab=billing`} className="hover:underline">
                  {c.companyName}
                </Link>
                <span className="text-xs text-slate-500">{c.nothing.map((n) => `${n.contractName}: ${n.reason}`).join(" · ")}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
