// The money gate: danger blocks money actions from an email until a manager has overridden with a reason.
// Used by the promote-to-quote, promote-to-invoice and record-director-decision handlers. With the
// emailScreening flag off it returns null at once and touches nothing, so those handlers behave exactly as
// they did. With it on: if the email has no screening yet, the plain-code rules run now (no model), and the
// result is stored; if the check itself cannot run, the action is refused with a 503 and the problem logged
// at error level, because a money action must not slip past a check nobody could read (only a flag that
// cannot be read counts as off, as everywhere). A danger result with no override for that very
// screening returns a 422 with a plain message; an override covers the screening it was made against.

import { TYPES, type Connection } from "tedious";
import { executeQuery } from "../db";
import { loadKnownWorld } from "./known";
import { FINDING_COPY, LEVEL_HEADLINE } from "./copy";
import { screeningEnabled } from "./run";
import { screen } from "./screen";
import { insertScreening, latestScreenings, loadEmailForScreening, overridesFor, type StoredScreening } from "./store";
import type { Finding } from "./types";

export const SCREENING_UNAVAILABLE_MESSAGE = "We couldn't check this email for risk just now. Try again in a minute.";

export type ScreeningRefusal =
  | {
      body: {
        code: "email_screening_danger";
        emailId: number;
        error: string;
        reasons: { advice: string; code: string; title: string }[];
        screeningId: number;
      };
      status: 422;
    }
  | { body: { code: "email_screening_unavailable"; error: string }; status: 503 };

function reasonsOf(findings: readonly Finding[]) {
  return findings
    .filter((f) => f.severity === "danger")
    .slice(0, 5)
    .map((f) => ({ advice: FINDING_COPY[f.code]?.advice ?? "", code: f.code, title: FINDING_COPY[f.code]?.title ?? "" }));
}

async function latestOrScreenNow(connection: Connection, emailId: number): Promise<StoredScreening | null> {
  const existing = (await latestScreenings(connection, [emailId])).get(emailId);
  if (existing && existing.level !== "unscreened") return existing;
  const email = await loadEmailForScreening(connection, emailId);
  if (!email) return null;
  const world = await loadKnownWorld(connection);
  const result = screen(email.input, world);
  const screeningId = await insertScreening(connection, emailId, result, "gate", null);
  return { createdAt: null, emailId, findings: result.findings, level: result.level, screeningId, toneLabels: [], toneRefusal: null, toneStatus: result.toneStatus };
}

/** Null to go ahead; a refusal to answer with. Never throws. */
export async function emailScreeningRefusal(connection: Connection, emailId: number, logError: (message: string) => void = () => undefined): Promise<ScreeningRefusal | null> {
  // The flag read answers false when it cannot be read (it never throws): that counts as off.
  if (!(await screeningEnabled(connection))) return null;
  try {
    const screening = await latestOrScreenNow(connection, emailId);
    if (screening === null || screening.level !== "danger") return null;
    const overrides = await overridesFor(connection, [screening.screeningId]);
    if (overrides.length > 0) return null;
    return {
      body: {
        code: "email_screening_danger",
        emailId,
        error: `${LEVEL_HEADLINE.danger}. A manager can approve using it, with a reason, from the email.`,
        reasons: reasonsOf(screening.findings),
        screeningId: screening.screeningId,
      },
      status: 422,
    };
  } catch (error) {
    logError(`email screening gate could not run for email ${emailId}: ${error instanceof Error ? error.message.slice(0, 160) : "error"}`);
    return { body: { code: "email_screening_unavailable", error: SCREENING_UNAVAILABLE_MESSAGE }, status: 503 };
  }
}

/**
 * The same gate for a file claimed straight from an email onto a job: the email(s) that carry this blob are found by
 * name and each must pass. Flag off: null at once. Flag on and the email cannot be found or read: refused (503).
 */
export async function emailScreeningRefusalForBlob(connection: Connection, blobName: string, logError: (message: string) => void = () => undefined): Promise<ScreeningRefusal | null> {
  if (!(await screeningEnabled(connection))) return null;
  try {
    const rows = await executeQuery(connection, "SELECT EmailID FROM Emails WHERE CHARINDEX(@BlobName, AttachmentBlobs) > 0", [{ name: "BlobName", type: TYPES.NVarChar, value: blobName }]);
    if (rows.length === 0) throw new Error("no email carries this attachment");
    for (const row of rows) {
      const refusal = await emailScreeningRefusal(connection, Number(row.EmailID), logError);
      if (refusal) return refusal;
    }
    return null;
  } catch (error) {
    logError(`email screening gate could not run for attachment claim: ${error instanceof Error ? error.message.slice(0, 160) : "error"}`);
    return { body: { code: "email_screening_unavailable", error: SCREENING_UNAVAILABLE_MESSAGE }, status: 503 };
  }
}
