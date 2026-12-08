// BL-8 / left-outs C1-C3: which of a contractor's fields hold an edit made in Floorplan that never reached
// myBuildings. The evidence is the contractor.update ledger row, written by updateContractorDetails with
// computed.myBuildingsPushed. Rows from before that fact was recorded say nothing, so they hold nothing.

export interface UnsentEditRow {
  Before: string | null;
  After: string | null;
  Computed: string | null;
}

const normal = (v: unknown) => (typeof v === "string" ? v.trim() : v ?? null);

function parse(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * `rows` are the contractor.update rows written since the contractor's last sync, oldest first.
 * A pushed row sent the whole detail set, so it settles every earlier unsent edit. An unsent row holds the
 * fields it changed. A row with no push fact is ignored.
 */
export function unsentEditFields(rows: UnsentEditRow[], editable: readonly string[]): Set<string> {
  const held = new Set<string>();
  for (const row of rows) {
    const pushed = parse(row.Computed)?.myBuildingsPushed;
    if (pushed === true) held.clear();
    if (pushed !== false) continue;
    const before = parse(row.Before) ?? {};
    const after = parse(row.After) ?? {};
    for (const field of editable) {
      if (field in after && normal(before[field]) !== normal(after[field])) held.add(field);
    }
  }
  return held;
}
