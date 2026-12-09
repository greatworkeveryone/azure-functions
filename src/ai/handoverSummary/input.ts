// handover_summary (notes/m2): what the model is shown. The item's history is quoted data, one JSON-quoted
// line per entry, never instructions. Nothing else about the person is sent: no leave kind, no sign-in dates.

export const HANDOVER_PURPOSE_ID = "handover_summary";
export const MAX_HISTORY_ENTRIES = 12;
export const MAX_ENTRY_CHARS = 300;
export const MAX_LABEL_CHARS = 200;
export const HANDOVER_MAX_INPUT_CHARS = 6_000;

export interface HistoryEntry {
  at: string;
  by: string;
  text: string;
}

const clip = (text: string, max: number): string => text.replace(/\s+/g, " ").trim().slice(0, max);

/** The text the purpose works on: the item's name, then its history, oldest first, every value quoted. */
export function buildHandoverInput(label: string, history: readonly HistoryEntry[]): string {
  const lines = history.slice(-MAX_HISTORY_ENTRIES).map((entry) => `${JSON.stringify(clip(entry.at, 10))} ${JSON.stringify(clip(entry.by, 80))} ${JSON.stringify(clip(entry.text, MAX_ENTRY_CHARS))}`);
  return `Item: ${JSON.stringify(clip(label, MAX_LABEL_CHARS))}\nHistory (date, who, what):\n${lines.join("\n")}`;
}
