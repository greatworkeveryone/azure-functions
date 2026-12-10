// Owning entities: the list a building's "Registered owner / entity" is chosen from.
// Pure helpers shared by the entity handlers.

export const ENTITY_NAME_MAX = 240;

/** A name: trimmed, single-spaced, 1 to 240 characters, no control characters. */
export function parseEntityName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().replace(/\s+/g, " ");
  return name.length >= 1 && name.length <= ENTITY_NAME_MAX && !/[\x00-\x1f\x7f]/.test(name) ? name : null;
}

/** An id sent by the browser: a positive 32-bit integer. */
export function parseEntityId(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647 ? value : null;
}

/** The version an entity was read at (a 16-character hex ROWVERSION), or null when it is not one. */
export function parseEntityVersion(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{16}$/i.test(value) ? value.toLowerCase() : null;
}

/** An ABN: blank is none, otherwise 11 digits (spaces allowed), stored as "12 345 678 901". `undefined` means not valid. */
export function parseAbn(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text) return null;
  if (!/^[\d ]+$/.test(text)) return undefined;
  const digits = text.replace(/ /g, "");
  return digits.length === 11 ? `${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5, 8)} ${digits.slice(8)}` : undefined;
}

/** A MYOB company file id: blank is none; otherwise printable text up to 64 characters. `undefined` means not valid. */
export function parseCompanyFileId(value: unknown): string | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return /^[\w-]{1,64}$/.test(text) ? text : undefined;
}

export const STALE_ENTITY = "This entity was changed by someone else since you opened it. Reload to see it as it is now.";
