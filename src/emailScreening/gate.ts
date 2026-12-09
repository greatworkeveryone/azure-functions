// The money gate: danger blocks money actions from an email until a manager has overridden with a reason.
// Used by the promote-to-quote, promote-to-invoice and record-director-decision handlers. With the
// emailScreening flag off it returns null at once and touches nothing, so those handlers behave exactly as
// they did. With it on: if the email has no screening yet, the plain-code rules run now (no model), and the
// result is stored; if the check itself cannot run, the action is allowed and the problem logged, because a
// broken screening step must never stop the office working. A danger result with no override for that very
// screening returns a 422 with a plain message; an override covers the screening it was made against.

import type { Connection } from "tedious";
import { loadKnownWorld } from "./known";
import { FINDING_COPY, LEVEL_HEADLINE } from "./copy";
import { screeningEnabled } from "./run";
import { screen } from "./screen";
import { insertScreening, latestScreenings, loadEmailForScreening, overridesFor, type StoredScreening } from "./store";
import type { Finding } from "./types";

export interface ScreeningRefusal {
  body: {
    code: "email_screening_danger";
    emailId: number;
    error: string;
    reasons: { advice: string; code: string; title: string }[];
    screeningId: number;
  };
  status: 422;
}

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
export async function emailScreeningRefusal(connection: Connection, emailId: number, warn: (message: string) => void = () => undefined): Promise<ScreeningRefusal | null> {
  try {
    if (!(await screeningEnabled(connection))) return null;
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
    warn(`email screening gate could not run for email ${emailId}: ${error instanceof Error ? error.message.slice(0, 160) : "error"}`);
    return null;
  }
}
