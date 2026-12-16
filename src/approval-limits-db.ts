import { Connection } from "tedious";
import { executeQuery } from "./db";

/** One dbo.ApprovalLimits row as SQL returns it. null = unlimited. Applies to quotes and invoices alike. */
export interface ApprovalLimit {
  MaxApprovalAmount: number | null;
  RoleName: string;
}

/**
 * Reads the limits fresh on every call (EFF-C1). They used to be cached for 5 minutes per Function instance, and only
 * the instance that handled an edit cleared its cache, so a lowered limit could still be exceeded on another instance.
 * It is one small table, so there is no cache: every enforcement path sees an edit on its next check. The name is kept
 * because many callers and tests refer to it.
 */
export async function getCachedApprovalLimits(connection: Connection): Promise<ApprovalLimit[]> {
  try {
    return (await executeQuery(connection, `SELECT RoleName, MaxApprovalAmount FROM ApprovalLimits`)) as ApprovalLimit[];
  } catch (error) {
    // Fails closed: no defaults are substituted, so every approval path that needs the limits stops with an error.
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[approval-limits] could not read dbo.ApprovalLimits (missing SELECT grant for the connection's identity, or the database is unreachable): ${detail}`);
    throw new Error(`Could not read the approval limits, so nothing was approved: ${detail}`);
  }
}

/** Kept so existing callers still compile; there is nothing to clear. */
export function invalidateApprovalLimitsCache(): void {}
