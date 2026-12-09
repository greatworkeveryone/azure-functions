// Screening a batch of recent mail. Called by the screening timer (src/functions/emailScreeningTimer.ts).
// For each email with no completed screening: the plain-code rules, then the tone read if the AI gateway
// has it switched on, then one appended row. It reads the email table and the known-party tables, and
// writes only dbo.EmailScreenings. It sends nothing, forwards nothing, replies to nothing and opens no link.
// One email failing never stops the next, and never changes the email: a failure appends a row saying "not
// screened", which the screen shows as exactly that, never as clear.

import type { Connection } from "tedious";
import { isFeatureEnabledForAnyone } from "../features/flags";
import { loadKnownWorld } from "./known";
import { screen } from "./screen";
import { insertScreening, unscreenedEmails, type EmailForScreening } from "./store";
import { readTone, type ToneOutcome, type ToneReader } from "./tone";
import type { Finding, KnownWorld } from "./types";

export const FEATURE_KEY = "emailScreening";

export interface ScreeningBatchDeps {
  /** How many days back mail is picked up (default 14). */
  lookbackDays?: number;
  log?: (message: string) => void;
  maxEmails?: number;
  now?: () => number;
  /** Stop starting new emails after this time (epoch ms). */
  until?: number;
  tone?: ToneReader;
  world?: KnownWorld;
}

export interface ScreeningBatchSummary {
  failed: number;
  screened: number;
  toneUnavailable: number;
}

const DEFAULT_LOOKBACK_DAYS = 14;
const DEFAULT_MAX_EMAILS = 10;
const MAX_ATTEMPTS = 3;
const NO_FINDINGS: Finding[] = [];

export function screeningEnabled(connection: Connection): Promise<boolean> {
  return isFeatureEnabledForAnyone(FEATURE_KEY, { connection });
}

async function screenOne(connection: Connection, email: EmailForScreening, world: KnownWorld, tone: ToneReader): Promise<{ toneOk: boolean }> {
  // A tone reader that fails leaves the plain-code result standing, marked "tone not read".
  const reading = await tone(email.emailId, email.input.subject, email.input.body).catch(
    (): ToneOutcome => ({ labels: [], promptVersion: null, refusal: "provider_error", status: "unavailable" }),
  );
  const result = screen(email.input, world, reading);
  await insertScreening(connection, email.emailId, result, "timer", reading.promptVersion);
  return { toneOk: reading.status !== "unavailable" };
}

/** Screens recent unscreened mail. Never throws for one bad email; the caller catches anything fatal. */
export async function runScreeningBatch(connection: Connection, deps: ScreeningBatchDeps = {}): Promise<ScreeningBatchSummary | null> {
  if (!(await screeningEnabled(connection))) return null;
  const now = deps.now ?? Date.now;
  const days = deps.lookbackDays ?? DEFAULT_LOOKBACK_DAYS;
  const since = new Date(now() - days * 24 * 60 * 60 * 1000);
  const emails = await unscreenedEmails(connection, since, deps.maxEmails ?? DEFAULT_MAX_EMAILS, MAX_ATTEMPTS);
  const summary: ScreeningBatchSummary = { failed: 0, screened: 0, toneUnavailable: 0 };
  if (emails.length === 0) return summary;
  const world = deps.world ?? (await loadKnownWorld(connection, now()));
  const tone = deps.tone ?? readTone;
  for (const email of emails) {
    if (deps.until !== undefined && now() >= deps.until) break;
    try {
      const { toneOk } = await screenOne(connection, email, world, tone);
      summary.screened++;
      if (!toneOk) summary.toneUnavailable++;
    } catch (error) {
      summary.failed++;
      deps.log?.(`email screening: email ${email.emailId} failed: ${error instanceof Error ? error.message.slice(0, 160) : "error"}`);
      try {
        await insertScreening(connection, email.emailId, { findings: NO_FINDINGS, level: "unscreened", toneLabels: [], toneRefusal: null, toneStatus: "skipped" }, "timer", null);
      } catch {
        // The marker could not be written either; the next run tries the email again.
      }
    }
  }
  return summary;
}
