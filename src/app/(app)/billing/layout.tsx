import { requirePermission } from "@/lib/session";
import { PageHeader } from "@/components/ui/page";

/**
 * The Billing area: the monthly run (what goes to Xero this month), to sort
 * out (decisions that are not the invoicing itself, including services to
 * match), customers and invoices. The section pills are rendered by the app
 * shell (see components/nav-config.ts); pages inside render their own
 * content only. Renewals and pricing sit with Contracts; automation is in
 * Settings.
 */
export default async function BillingLayout({ children }: { children: React.ReactNode }) {
  await requirePermission("finance.read");
  return (
    <>
      <PageHeader title="Billing" description="Contracts in, invoices out: what is due, what needs a decision, what has gone to Xero. Xero remains the source of truth for issued invoices and payments." />
      {children}
    </>
  );
}
