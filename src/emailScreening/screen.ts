// Putting a screening together. The level comes from the plain-code findings plus the tone labels, and the
// combination only ever goes up: a tone label can add a caution (or, beside another warning, a danger);
// nothing a model says can remove a finding or lower the level. The same function is used whether or not
// a model was available, so a model that is down gives the plain-code result, labelled "tone not read".

import { runRules } from "./rules";
import type { ToneOutcome } from "./tone";
import type { Finding, FindingCode, KnownWorld, RiskLevel, ScreeningInput, ScreeningResult, ToneLabel } from "./types";

const TONE_CODE: Record<ToneLabel, FindingCode> = {
  authority_claim: "tone_authority_claim",
  payment_redirection: "tone_payment_redirection",
  secrecy_request: "tone_secrecy_request",
  threat_or_penalty: "tone_threat_or_penalty",
  urgency_pressure: "tone_urgency_pressure",
};

/** Labels that, beside any other warning sign, make a danger: pressure to pay somewhere new, or to keep it quiet. */
const SERIOUS_TONE: ReadonlySet<ToneLabel> = new Set(["payment_redirection", "secrecy_request"]);

export function levelOf(findings: readonly Finding[]): RiskLevel {
  if (findings.some((f) => f.severity === "danger")) return "danger";
  if (findings.some((f) => f.severity === "caution")) return "caution";
  return "clear";
}

const NO_TONE: ToneOutcome = { labels: [], promptVersion: null, refusal: null, status: "skipped" };

/** Screens one email. `tone` is what the model said (or that it was not asked). Pure. */
export function screen(input: ScreeningInput, world: KnownWorld, tone: ToneOutcome = NO_TONE): ScreeningResult {
  const { findings: ruleFindings } = runRules(input, world);
  const hasOtherWarning = ruleFindings.some((f) => f.severity !== "info");
  const toneFindings: Finding[] = tone.labels.map((label) => ({
    code: TONE_CODE[label],
    detail: null,
    severity: SERIOUS_TONE.has(label) && hasOtherWarning ? "danger" : "caution",
  }));
  const findings = [...ruleFindings, ...toneFindings];
  return { findings, level: levelOf(findings), toneLabels: [...tone.labels], toneRefusal: tone.refusal, toneStatus: tone.status };
}
