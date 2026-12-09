// The only door the model's answer comes through (U4). The answer must be exactly {"labels": [...]} with each
// label one of five fixed words, no repeats. Any other key, any other word, any other shape is refused, and
// the gateway logs the refusal (invalid_output); screening then keeps its deterministic result. No sentence
// the model wrote is ever kept, shown or reused.

import { TONE_LABELS, type ToneLabel } from "../../emailScreening/types";
import { accept, isRecord, oneOf, refuse, unknownKeys } from "../validate";
import type { AiValidation } from "../types";

export interface ToneReading {
  labels: ToneLabel[];
}

export function checkToneReading(value: unknown): AiValidation<ToneReading> {
  if (!isRecord(value)) return refuse("The answer is not an object.");
  if (unknownKeys(value, ["labels"]).length > 0) return refuse("The answer has fields it should not.");
  const raw = value.labels;
  if (!Array.isArray(raw) || raw.length > TONE_LABELS.length) return refuse("labels is not a short list.");
  const labels: ToneLabel[] = [];
  for (const item of raw) {
    const label = oneOf(item, TONE_LABELS);
    if (label === null || labels.includes(label)) return refuse("labels holds a word that is not allowed, or a repeat.");
    labels.push(label);
  }
  return accept({ labels });
}
