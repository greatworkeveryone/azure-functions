import { OpRefusal } from "./inspectionLimits";

// An offline text edit carries the text the device last knew (the base). If the server's text has since been
// changed by someone else, the edit is refused whole, not written over theirs: the op rejection path keeps the
// person's words on their device and tells them (house rule 6). Ops from older clients carry no base and are
// applied as before.

export const TEXT_CONFLICT_REASON =
  "Someone else changed this first, so your text was not saved over theirs. Your text is kept on this device.";

const norm = (value: unknown): string => (typeof value === "string" ? value : "");

/** True when the op carried a base: a string, or null for a field that had no text. */
export function hasTextBase(base: unknown): boolean {
  return typeof base === "string" || base === null;
}

/** Throws OpRefusal when the stored text is neither what the edit started from nor what it sets. */
export function assertNoTextConflict(base: unknown, stored: unknown, next: unknown): void {
  if (!hasTextBase(base)) return;
  if (norm(stored) !== norm(base) && norm(stored) !== norm(next)) throw new OpRefusal(TEXT_CONFLICT_REASON);
}
