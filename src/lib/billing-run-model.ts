/**
 * The shapes of the monthly run screen, kept free of server imports so the
 * client list can use them. Built by `src/services/billing-month.ts`.
 */
import type { WorkspaceSummary } from "@/services/billing-workspace";

export type RunStatus = "ready" | "changed" | "blocked" | "sent" | "none";

export const RUN_STATUS_LABELS: Record<RunStatus, string> = { ready: "Ready", changed: "Changed", blocked: "Blocked", sent: "Sent", none: "Nothing due" };

export type RunPiece = {
  key: string;
  /** An agreement due and not yet drafted, or a draft prepared and not yet in Xero. */
  kind: "due" | "draft";
  label: string;
  href: string;
  period: { start: string; end: string } | null;
  net: number;
  previousNet: number | null;
  previousHref: string | null;
  delta: number | null;
  changed: boolean;
  /** Why the amount differs from last time, from the calculated lines. */
  reasons: string[];
  /** Why it needs a look (first invoice, failed approval, contract changed since, hand-prepared...). */
  flags: string[];
  lines: { description: string; amount: number }[];
};

export type RunCustomer = {
  companyId: string;
  companyName: string;
  status: RunStatus;
  xeroLinked: boolean;
  net: number;
  previousNet: number | null;
  delta: number | null;
  /** Agreements to prepare when this customer is sent. */
  contractIds: string[];
  /** Drafts already prepared, to send as they are. */
  draftIds: string[];
  pieces: RunPiece[];
  notes: string[];
  blockers: string[];
  sent: { draftId: string; reference: string; net: number; xeroInvoiceNumber: string | null }[];
  nothing: { contractId: string; contractName: string; reason: string; draftId: string | null }[];
};

export type MonthlyRun = {
  asOf: string;
  customers: RunCustomer[];
  totals: { toSend: number; ready: number; changed: number; blocked: number; sent: number; none: number; readyNet: number };
  summary: WorkspaceSummary;
};

