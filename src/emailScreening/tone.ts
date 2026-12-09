// The tone read: the one place screening talks to a model, and only through the AI gateway (runAi), which
// redacts personal details, logs the call and refuses anything the purpose's validator does not accept.
// What comes back is a list of fixed labels or nothing. A refusal, an error or a bad answer is "unavailable",
// never "clear": the caller keeps its plain-code result and says the tone was not read.

import { readAiConfig, runAi, type AiActor, type AiRefusalCode } from "../ai";
import { buildScreeningInput } from "../ai/emailScreening/input";
import type { ToneReading } from "../ai/emailScreening/validate";
import type { ToneLabel, ToneStatus } from "./types";

export const TONE_PURPOSE = "email_screening_tone";

const SYSTEM_ACTOR: AiActor = { email: null, kind: "system", name: "Email screening", role: null, userId: null };

export interface ToneOutcome {
  labels: ToneLabel[];
  /** An enumerated refusal code from the gateway, or null. Never provider text. */
  refusal: AiRefusalCode | null;
  status: ToneStatus;
  promptVersion: string | null;
}

export type ToneReader = (emailId: number, subject: string | null, body: string | null) => Promise<ToneOutcome>;

export function toneAvailable(): boolean {
  const config = readAiConfig();
  return config.enabled && config.enabledPurposes.includes(TONE_PURPOSE);
}

const skipped: ToneOutcome = { labels: [], promptVersion: null, refusal: null, status: "skipped" };

/** Asks the model for the tone labels. Never throws; never returns anything but fixed labels. */
export const readTone: ToneReader = async (emailId, subject, body) => {
  if (!toneAvailable()) return skipped;
  try {
    const result = await runAi<ToneReading>({
      actor: SYSTEM_ACTOR,
      input: buildScreeningInput(subject, body),
      purpose: TONE_PURPOSE,
      recordId: String(emailId),
      recordType: "email",
    });
    if (!result.ok) return { labels: [], promptVersion: result.meta.promptVersion, refusal: result.refusal.code, status: "unavailable" };
    return { labels: result.output.labels, promptVersion: result.meta.promptVersion, refusal: null, status: "ok" };
  } catch {
    return { labels: [], promptVersion: null, refusal: "provider_error", status: "unavailable" };
  }
};
