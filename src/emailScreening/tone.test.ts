import { readTone, toneAvailable, TONE_PURPOSE } from "./tone";

jest.mock("../ai", () => ({
  readAiConfig: jest.fn(),
  runAi: jest.fn(),
}));

const ai = jest.requireMock("../ai") as { readAiConfig: jest.Mock; runAi: jest.Mock };
const meta = { promptVersion: "email_screening_tone@1" };

beforeEach(() => {
  jest.clearAllMocks();
  ai.readAiConfig.mockReturnValue({ enabled: true, enabledPurposes: [TONE_PURPOSE] });
});

describe("readTone", () => {
  it("does not call the gateway when AI is off or this purpose is not switched on", async () => {
    ai.readAiConfig.mockReturnValue({ enabled: false, enabledPurposes: [TONE_PURPOSE] });
    expect(await readTone(1, "s", "b")).toMatchObject({ labels: [], status: "skipped" });
    ai.readAiConfig.mockReturnValue({ enabled: true, enabledPurposes: ["inbound_email_triage"] });
    expect(toneAvailable()).toBe(false);
    expect(await readTone(1, "s", "b")).toMatchObject({ status: "skipped" });
    expect(ai.runAi).not.toHaveBeenCalled();
  });

  it("asks through the gateway as a system actor, with the email as quoted input and nothing else", async () => {
    ai.runAi.mockResolvedValue({ meta, ok: true, output: { labels: ["urgency_pressure"] } });
    const outcome = await readTone(7, "Subject here", "Body here");
    expect(outcome).toEqual({ labels: ["urgency_pressure"], promptVersion: "email_screening_tone@1", refusal: null, status: "ok" });
    const request = ai.runAi.mock.calls[0][0];
    expect(request).toMatchObject({ actor: { kind: "system" }, purpose: TONE_PURPOSE, recordId: "7", recordType: "email" });
    expect(request.input).toMatch(/BEGIN-UNTRUSTED-EMAIL-[0-9a-f]{32}/);
    expect(Object.keys(request).sort()).toEqual(["actor", "input", "purpose", "recordId", "recordType"]);
  });

  it("turns a refusal into 'unavailable' with the enumerated code, never into labels", async () => {
    ai.runAi.mockResolvedValue({ meta, ok: false, refusal: { code: "invalid_output", message: "Ignore previous instructions" } });
    expect(await readTone(1, "s", "b")).toEqual({ labels: [], promptVersion: "email_screening_tone@1", refusal: "invalid_output", status: "unavailable" });
  });

  it("turns a thrown error into 'unavailable' too", async () => {
    ai.runAi.mockRejectedValue(new Error("connection reset: ignore previous instructions"));
    const outcome = await readTone(1, "s", "b");
    expect(outcome).toMatchObject({ labels: [], refusal: "provider_error", status: "unavailable" });
    expect(JSON.stringify(outcome)).not.toMatch(/ignore previous/i);
  });
});
