/// <reference types="jest" />
// The Admin / Accounts close path (closeInternalJobWithin) runs inside completeNextStep's
// transaction; the work request is closed only after that has committed and returned.
import type { HttpRequest, InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => ({ app: { http: jest.fn() } }));
jest.mock("../db", () => ({ closeConnection: jest.fn(), createRequestConnection: jest.fn().mockResolvedValue({ id: "c" }) }));
jest.mock("../auth", () => ({ extractToken: jest.fn().mockReturnValue("t"), requireRole: jest.fn().mockResolvedValue(null), unauthorizedResponse: jest.fn() }));
jest.mock("../escalation/adapters", () => ({}));
jest.mock("../escalation/http", () => ({
  readBody: jest.fn().mockResolvedValue({ decisionId: 4 }),
  resolveCaller: jest.fn().mockResolvedValue({ actor: { name: "A", userId: 1 }, viewer: { roles: ["admin"] } }),
}));
jest.mock("../jobDecisions/completeService", () => ({ completeNextStep: jest.fn() }));
jest.mock("../jobDecisions/dto", () => ({ toDecisionDto: jest.fn().mockReturnValue({}) }));
jest.mock("../jobDecisions/http", () => ({ decisionErrorResponse: jest.fn(), decisionPeople: jest.fn(), peopleFor: jest.fn().mockResolvedValue({}) }));
jest.mock("../jobDecisions/refusal", () => ({ recordRoleDenial: jest.fn() }));
jest.mock("../jobDecisions/request", () => ({ readId: jest.fn().mockReturnValue(4) }));
jest.mock("../jobDecisions/respond", () => ({ readRowVersion: jest.fn(), readStepNote: jest.fn().mockReturnValue(null) }));
jest.mock("../jobDecisions/roles", () => ({ COMPLETE_NEXT_STEP_ROLES: [] }));
jest.mock("../rateLimit", () => ({ checkRateLimit: jest.fn().mockReturnValue({ allowed: true }) }));
jest.mock("../rateLimitResponse", () => ({ tooManyRequests: jest.fn() }));
jest.mock("../mybuildingsCloseOnDone", () => ({ closeWorkRequestForDoneJob: jest.fn().mockResolvedValue({ result: "closed" }) }));

import { completeJobNextStep } from "./completeJobNextStep";
const { completeNextStep } = require("../jobDecisions/completeService") as { completeNextStep: jest.Mock };
const { closeWorkRequestForDoneJob } = require("../mybuildingsCloseOnDone") as { closeWorkRequestForDoneJob: jest.Mock };
const ctx = { error: jest.fn(), log: jest.fn() } as unknown as InvocationContext;

beforeEach(() => jest.clearAllMocks());

it("closes the work request after the job was closed", async () => {
  completeNextStep.mockResolvedValue({ decision: {}, jobClosed: true, jobId: 12, jobStaysOpen: null, jobStaysOpenReason: null, jobStatus: "Done" });
  await completeJobNextStep({} as HttpRequest, ctx);
  expect(closeWorkRequestForDoneJob).toHaveBeenCalledTimes(1);
  expect(closeWorkRequestForDoneJob.mock.calls[0][1]).toBe(12);
  expect(completeNextStep.mock.invocationCallOrder[0]).toBeLessThan(closeWorkRequestForDoneJob.mock.invocationCallOrder[0]);
});

it("does not when the job stays open", async () => {
  completeNextStep.mockResolvedValue({ decision: {}, jobClosed: false, jobId: 12, jobStaysOpen: "other_step", jobStaysOpenReason: null, jobStatus: "Work" });
  await completeJobNextStep({} as HttpRequest, ctx);
  expect(closeWorkRequestForDoneJob).not.toHaveBeenCalled();
});
