import { redirect } from "next/navigation";
import { requirePermission } from "@/lib/session";
import { can } from "@/lib/permissions";

/**
 * The Billing area opens on the monthly run for people who can prepare
 * invoices and on "To sort out" for everyone else. Older links carried the
 * attention filters on this address (?group=, ?kind=, ?company=, ?view=);
 * they are forwarded with their filters intact.
 */
export default async function BillingHome({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const me = await requirePermission("finance.read");
  const sp = await searchParams;
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) if (typeof v === "string" && v) q.set(k, v);
  if ([...q.keys()].length) redirect(`/billing/sort-out?${q.toString()}`);
  redirect(can(me.role, "invoice.prepare") ? "/billing/run" : "/billing/sort-out");
}
