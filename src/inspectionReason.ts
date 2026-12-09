// Why an inspection is being done: a routine walk-through, or one after an event (a cyclone, a flood).
// A post-event inspection is where a disaster's jobs are raised from, instead of being typed in by hand.

export const INSPECTION_REASONS = ["routine", "post_event"] as const;
export type InspectionReason = (typeof INSPECTION_REASONS)[number];
export const EVENT_LABEL_MAX = 120;

export interface InspectionReasonFields {
  eventLabel: string | null;
  majorEventId: number | null;
  reason: InspectionReason;
}

/**
 * Reads Reason / EventLabel / MajorEventId from a create body. Absent fields mean a routine inspection, so an
 * older client that never sends them is unchanged. A routine inspection carries no label and no event.
 * Returns the sentence to show when something is wrong.
 */
export function parseInspectionReason(body: Record<string, unknown> | null | undefined): InspectionReasonFields | { error: string } {
  const rawReason = body?.Reason;
  const reason: InspectionReason = rawReason === undefined || rawReason === null ? "routine" : (rawReason as InspectionReason);
  if (!INSPECTION_REASONS.includes(reason)) return { error: "Reason must be routine or post_event." };

  const rawLabel = body?.EventLabel;
  if (rawLabel !== undefined && rawLabel !== null && typeof rawLabel !== "string") return { error: "Say what happened in words." };
  const label = typeof rawLabel === "string" ? rawLabel.trim() : "";
  if (label.length > EVENT_LABEL_MAX) return { error: `Keep what happened to ${EVENT_LABEL_MAX} characters.` };

  const rawEvent = body?.MajorEventId;
  if (rawEvent !== undefined && rawEvent !== null && (typeof rawEvent !== "number" || !Number.isInteger(rawEvent) || rawEvent <= 0)) {
    return { error: "MajorEventId must be a whole number." };
  }

  if (reason === "routine") return { eventLabel: null, majorEventId: null, reason };
  return { eventLabel: label || null, majorEventId: (rawEvent as number | null | undefined) ?? null, reason };
}
