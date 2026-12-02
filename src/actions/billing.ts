"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireActionPermission } from "@/lib/session";
import { runAction, type ActionResult } from "@/lib/action-result";
import { getAppSettings } from "@/lib/settings";
import { sendMonthlyRun, type SendRunResult } from "@/services/billing-month";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const sendSchema = z.object({
  asOf: date,
  invoiceDate: date.optional(),
  consolidate: z.boolean().default(true),
  contractIds: z.array(z.uuid()).max(2000),
  draftIds: z.array(z.uuid()).max(2000),
  send: z.boolean(),
});

/**
 * The monthly run's one action: prepare the ticked customers' agreements
 * and, with `send`, create every resulting draft in Xero as a draft invoice.
 * Preparing needs invoice.prepare; sending also needs invoice.approve.
 */
export async function sendMonthlyRunAction(input: z.input<typeof sendSchema>): Promise<ActionResult<SendRunResult>> {
  return runAction(async () => {
    const u = await requireActionPermission("invoice.prepare");
    const p = sendSchema.parse({ ...input, invoiceDate: input.invoiceDate || undefined });
    if (p.send) await requireActionPermission("invoice.approve");
    const settings = await getAppSettings();
    const result = await sendMonthlyRun(p, u.id, settings.currency);
    revalidatePath("/billing", "layout");
    revalidatePath("/contracts", "layout");
    revalidatePath("/companies", "layout");
    return result;
  });
}
