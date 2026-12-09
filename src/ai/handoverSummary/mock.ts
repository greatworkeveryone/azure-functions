// handover_summary: the stand-in for a model (AI_PROVIDER=mock). Deterministic, no network: it says how many
// things happened and repeats the latest one, which passes the same checks as a real model's reply.

export function mockHandoverSummary(input: string): string {
  const entries = input.split("\n").slice(2).filter((line) => line.trim() !== "");
  if (entries.length === 0) return "Nothing has happened on this since it was handed over.";
  const last = entries[entries.length - 1].match(/"((?:[^"\\]|\\.)*)"\s*$/)?.[1] ?? "";
  const plain = last.replace(/\\"/g, "'").replace(/[<>`*#_]|:\/\//g, "").trim();
  const count = entries.length === 1 ? "1 thing has happened" : `${entries.length} things have happened`;
  return `${count} on this since it was handed over. The latest: ${plain.replace(/[.!?]+$/, "")}.`;
}
