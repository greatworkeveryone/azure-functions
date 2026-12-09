/// <reference types="jest" />
import { parseInspectionReason } from "../inspectionReason";

describe("parseInspectionReason", () => {
  it("treats a body without the fields (an older saved draft) as routine", () => {
    expect(parseInspectionReason({ BuildingId: 3 })).toEqual({ eventLabel: null, majorEventId: null, reason: "routine" });
    expect(parseInspectionReason(null)).toEqual({ eventLabel: null, majorEventId: null, reason: "routine" });
  });
  it("keeps the label and event for post_event, trimmed", () => {
    expect(parseInspectionReason({ EventLabel: "  Cyclone, 12 Dec ", MajorEventId: 4, Reason: "post_event" })).toEqual({ eventLabel: "Cyclone, 12 Dec", majorEventId: 4, reason: "post_event" });
  });
  it("drops a label and event sent with a routine inspection", () => {
    expect(parseInspectionReason({ EventLabel: "x", MajorEventId: 4, Reason: "routine" })).toEqual({ eventLabel: null, majorEventId: null, reason: "routine" });
  });
  it("refuses an unknown reason, an over-long label and a bad event id", () => {
    expect(parseInspectionReason({ Reason: "party" })).toHaveProperty("error");
    expect(parseInspectionReason({ EventLabel: "x".repeat(121), Reason: "post_event" })).toHaveProperty("error");
    expect(parseInspectionReason({ EventLabel: "x".repeat(120), Reason: "post_event" })).not.toHaveProperty("error");
    expect(parseInspectionReason({ MajorEventId: "4", Reason: "post_event" })).toHaveProperty("error");
    expect(parseInspectionReason({ MajorEventId: -1, Reason: "post_event" })).toHaveProperty("error");
    expect(parseInspectionReason({ EventLabel: 5, Reason: "post_event" })).toHaveProperty("error");
  });
});
