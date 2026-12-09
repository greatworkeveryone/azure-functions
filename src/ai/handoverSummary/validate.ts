// handover_summary (notes/m2): what a model's reply has to be before a person reads it. Plain text, at most
// three sentences, no markup or links, and no money figure that was not in what the model was given.

import { accept, refuse } from "../validate";
import type { AiValidation } from "../types";

export const MAX_SUMMARY_SENTENCES = 3;
export const MAX_SUMMARY_CHARS = 600;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const NOT_PLAIN = /[<>`*#_]|:\/\/|\[[^\]]*\]\(/;
const MONEY = /(?:\$|AUD\s?|USD\s?)\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:dollars|AUD)\b/gi;
const digitsOf = (text: string): string => text.replace(/[^\d.]/g, "").replace(/\.$/, "");

export function sentenceCount(text: string): number {
  return text.split(/(?<=[.!?])\s+/).filter((part) => part.trim() !== "").length;
}

export function checkHandoverSummary(value: unknown, input?: string): AiValidation<string> {
  if (typeof value !== "string") return refuse("The reply was not text");
  const text = value.replace(/\s+/g, " ").trim();
  if (text === "") return refuse("The reply was empty");
  if (text.length > MAX_SUMMARY_CHARS) return refuse("The reply was too long");
  if (CONTROL.test(value) || NOT_PLAIN.test(text)) return refuse("The reply was not plain text");
  if (sentenceCount(text) > MAX_SUMMARY_SENTENCES) return refuse("The reply had more than three sentences");
  const given = new Set((input?.match(MONEY) ?? []).map(digitsOf));
  for (const figure of text.match(MONEY) ?? []) {
    if (!given.has(digitsOf(figure))) return refuse("The reply gave a money figure that was not in the history");
  }
  return accept(text);
}
