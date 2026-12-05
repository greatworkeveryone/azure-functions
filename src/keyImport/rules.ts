// What a key may be called and be: the one copy of the import's field rules. The template, the
// preview and the import all read these, so they cannot disagree.

export const KEY_SUB_TYPES = [
  "Normal", "BiLock", "Dimpled", "Safe", "Laser Tracked", "Cylinder",
  "Tubular", "Window", "Fob (RFID)", "Keycard", "Padlock", "ABLOY", "Lockwood",
] as const;

export const CODE_SUB_TYPES = [
  "Door Code", "Mechanical Code Lock", "Electronic Keypad", "Smart Lock", "Padlock/Chain",
] as const;

export const ITEM_TYPES = ["key", "code"] as const;
export const REGISTRATIONS = ["standard", "registered"] as const;

// A key number or code ID: letters, digits and - _ . / only. Mirrors
// command-centre's KEY_NUMBER_PATTERN (src/helpers/keys.ts); this copy enforces.
export const KEY_NUMBER_PATTERN = /^[A-Za-z0-9._/-]+$/;
export const KEY_NUMBER_RULE = "Key number can only use letters, numbers and - _ . /";

/** Largest key spreadsheet accepted. A real register is well under 1 MB. */
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 2000; // matches serviceScheduleImport
