// Library sections (LB6): the fixed list that replaces a procedure's free-text category.
// Pure helpers shared by the section handlers and the procedure save.

export const SECTION_NAME_MAX = 100;
export const SECTION_REASON_MIN = 10;
export const SECTION_REASON_MAX = 500;

/** A section name: trimmed, 1 to 100 characters, no control characters. */
export function parseSectionName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().replace(/\s+/g, " ");
  return name.length >= 1 && name.length <= SECTION_NAME_MAX && !/[\x00-\x1f\x7f]/.test(name) ? name : null;
}

/** An id sent by the browser: a positive 32-bit integer. */
export function parseSectionId(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647 ? value : null;
}

/** The version a section was read at (a 16-character hex ROWVERSION), or null when it is not one. */
export function parseSectionVersion(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{16}$/i.test(value) ? value.toLowerCase() : null;
}

export function parseSectionReason(value: unknown): string | null {
  const reason = typeof value === "string" ? value.trim() : "";
  return reason.length >= SECTION_REASON_MIN && reason.length <= SECTION_REASON_MAX ? reason : null;
}

export const STALE_SECTION = "This section was changed by someone else since you opened it. Reload to see it as it is now.";
