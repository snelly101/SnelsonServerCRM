import Link from "next/link";

export type SortOutTab = "all" | "services" | "accounts" | "quantities" | "prices" | "data" | "invoices" | "renewals" | "supplier" | "accepted";

const TABS: { key: SortOutTab; label: string; href: string }[] = [
  { key: "all", label: "Everything", href: "/billing/sort-out" },
  { key: "services", label: "Services to match", href: "/billing/services" },
  { key: "accounts", label: "Accounts to link", href: "/billing/sort-out?group=matching" },
  { key: "quantities", label: "Quantities", href: "/billing/sort-out?group=quantities" },
  { key: "prices", label: "Prices and costs", href: "/billing/sort-out?group=prices" },
  { key: "renewals", label: "Renewals", href: "/billing/sort-out?group=renewals" },
  { key: "invoices", label: "Invoices", href: "/billing/sort-out?group=invoices" },
  { key: "supplier", label: "Supplier bills", href: "/billing/sort-out?group=supplier" },
  { key: "data", label: "Data", href: "/billing/sort-out?group=data" },
  { key: "accepted", label: "Accepted exceptions", href: "/billing/sort-out?view=accepted" },
];

/**
 * The one row of pills across "To sort out": the list of things to decide
 * and the service matching screen are two addresses but read as one place.
 * Counts are shown where the page has them; a tab with nothing is greyed.
 */
export function SortOutNav({ current, counts }: { current: SortOutTab; counts?: Partial<Record<SortOutTab, number>> }) {
  return (
    <div className="pill-group max-w-full overflow-x-auto no-scrollbar">
      {TABS.map((t) => {
        const n = counts?.[t.key];
        const active = current === t.key;
        return (
          <Link key={t.key} href={t.href} aria-current={active ? "page" : undefined} className={`pill ${active ? "pill-active" : ""} ${n === 0 && !active ? "text-slate-400" : ""}`}>
            {t.label}
            {n !== undefined && <span className="text-[11px] opacity-70">{n}</span>}
          </Link>
        );
      })}
    </div>
  );
}
