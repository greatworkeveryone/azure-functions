/// <reference types="jest" />
import { closeWorkRequestForDoneJob, CLOSE_FAILURE_TEXT, CLOSE_UNCONFIRMED_TEXT,
  CLOSE_TIMEOUT_MS, CLOSE_SUCCESS_TEXT } from "./mybuildingsCloseOnDone";
import { executeQuery } from "./db";
import { insertJobEvent } from "./jobDecisions/decisionsStore";
import { bulkStatusUpdate, fetchWorkRequestById, MyBuildingsStagingWriteError } from "./mybuildings-client";
import { readIsTest } from "./test-data";

jest.mock("./db", () => ({ executeQuery: jest.fn() }));
jest.mock("./jobDecisions/decisionsStore", () => ({ insertJobEvent: jest.fn() }));
jest.mock("./functions/workRequests", () => ({ upsertWorkRequest: jest.fn() }));
jest.mock("./mybuildings-client", () => {
  class MyBuildingsStagingWriteError extends Error {}
  return { MyBuildingsStagingWriteError, bulkStatusUpdate: jest.fn(), fetchWorkRequestById: jest.fn() };
});
jest.mock("./test-data", () => {
  const actual = jest.requireActual("./test-data");
  return { ...actual, readIsTest: jest.fn() };
});

const run = executeQuery as jest.Mock;
const update = bulkStatusUpdate as jest.Mock;
const event = insertJobEvent as jest.Mock;
const isTest = readIsTest as jest.Mock;
const log = { error: jest.fn(), log: jest.fn() };
const conn = {} as never;
const ON = { MYBUILDINGS_CLOSE_ON_DONE: "true", AZURE_FUNCTIONS_ENVIRONMENT: "Production" };

function db(over: { job?: object | null; wr?: object | null; open?: number } = {}) {
  run.mockImplementation(async (_c: unknown, sql: string) => {
    if (sql.includes("FROM Jobs WHERE JobID")) return over.job === null ? [] : [{ IsArchived: false, Status: "Done", WorkRequestID: 77, ...over.job }];
    if (sql.includes("FROM WorkRequests")) return over.wr === null ? [] : [{ StatusID: 2, ...over.wr }];
    return [{ Open: over.open ?? 0 }];
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  isTest.mockResolvedValue(false);
  (fetchWorkRequestById as jest.Mock).mockResolvedValue({ StatusID: 4, WorkRequestID: 77 });
  update.mockResolvedValue({ outcome: "success" });
  db();
});

const skip = async (env: NodeJS.ProcessEnv) => {
  const out = await closeWorkRequestForDoneJob(conn, 5, log, env);
  expect(out.result).toBe("skipped");
  expect(update).not.toHaveBeenCalled();
  expect(event).not.toHaveBeenCalled();
};

it("does nothing when the switch is off", async () => {
  await skip({ AZURE_FUNCTIONS_ENVIRONMENT: "Production" });
  expect(run).not.toHaveBeenCalled();
});
it("does nothing on staging", async () => skip({ ...ON, AZURE_FUNCTIONS_ENVIRONMENT: "Staging" }));
it("does nothing for a test job", async () => { isTest.mockResolvedValue(true); await skip(ON); });
it("does nothing without a work request", async () => { db({ job: { WorkRequestID: null } }); await skip(ON); });
it("does nothing for an archived job or one not Done", async () => {
  db({ job: { IsArchived: true } }); await skip(ON);
  db({ job: { Status: "Work" } }); await skip(ON);
});
it("does nothing when the work request is not mirrored", async () => { db({ wr: null }); await skip(ON); });
it.each([4, 5])("does nothing when the work request is already status %i", async (StatusID) => { db({ wr: { StatusID } }); await skip(ON); });
it("does nothing while another job on the same request is open", async () => { db({ open: 1 }); await skip(ON); });

it("closes the work request with exactly the fixed payload, then records success", async () => {
  const out = await closeWorkRequestForDoneJob(conn, 5, log, ON);
  expect(out).toEqual({ result: "closed" });
  expect(update).toHaveBeenCalledTimes(1);
  const [items] = update.mock.calls[0];
  expect(items).toEqual([{ Comment: "Closed in Floorplan. Job 5.", NewStatusID: 4, WorkRequestID: 77 }]);
  expect("TotalCost" in items[0]).toBe(false);
  expect(event).toHaveBeenCalledWith(conn, expect.objectContaining({ jobId: 5, text: CLOSE_SUCCESS_TEXT }));
});

const fetchWr = fetchWorkRequestById as jest.Mock;
const texts = () => event.mock.calls.map((c) => c[1].text);

it("a 200 that carries a failure is not recorded as closed", async () => {
  update.mockResolvedValue({ outcome: "failed" });
  await expect(closeWorkRequestForDoneJob(conn, 5, log, ON)).resolves.toEqual({ result: "failed" });
  expect(texts()).toEqual([CLOSE_FAILURE_TEXT]);
});

it("an unreadable 200 is checked by reading the request back: closed means success", async () => {
  update.mockResolvedValue({ outcome: "unreadable" });
  await expect(closeWorkRequestForDoneJob(conn, 5, log, ON)).resolves.toEqual({ result: "closed" });
  expect(fetchWr).toHaveBeenCalledWith(77);
  expect(texts()).toEqual([CLOSE_SUCCESS_TEXT]);
});

it("an unreadable 200 with the request still open is a failure", async () => {
  update.mockResolvedValue({ outcome: "unreadable" });
  fetchWr.mockResolvedValue({ StatusID: 2, WorkRequestID: 77 });
  await expect(closeWorkRequestForDoneJob(conn, 5, log, ON)).resolves.toEqual({ result: "failed" });
  expect(texts()).toEqual([CLOSE_FAILURE_TEXT]);
});

it("a write error that did land (request now closed) is not reported as a failure", async () => {
  update.mockRejectedValue(new Error("socket hang up"));
  await expect(closeWorkRequestForDoneJob(conn, 5, log, ON)).resolves.toEqual({ result: "closed" });
  expect(texts()).toEqual([CLOSE_SUCCESS_TEXT]);
});

it("says so when it cannot tell", async () => {
  update.mockResolvedValue({ outcome: "unreadable" });
  fetchWr.mockRejectedValue(new Error("down"));
  await expect(closeWorkRequestForDoneJob(conn, 5, log, ON)).resolves.toEqual({ result: "failed" });
  expect(texts()).toEqual([CLOSE_UNCONFIRMED_TEXT]);
});

it("resolves and records a failure when myBuildings throws", async () => {
  update.mockRejectedValue(new Error("boom https://secret.example token"));
  fetchWr.mockResolvedValue({ StatusID: 2, WorkRequestID: 77 });
  await expect(closeWorkRequestForDoneJob(conn, 5, log, ON)).resolves.toEqual({ result: "failed" });
  expect(event).toHaveBeenCalledWith(conn, expect.objectContaining({ text: CLOSE_FAILURE_TEXT }));
  expect(JSON.stringify(log.error.mock.calls)).not.toMatch(/secret|token/);
});

it("records a failure when myBuildings does not answer in time and the request is still open", async () => {
  jest.useFakeTimers();
  try {
    fetchWr.mockResolvedValue({ StatusID: 2, WorkRequestID: 77 });
    update.mockReturnValue(new Promise(() => {}));
    const pending = closeWorkRequestForDoneJob(conn, 5, log, ON);
    await jest.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS + 1);
    await expect(pending).resolves.toEqual({ result: "failed" });
    expect(event).toHaveBeenCalledWith(conn, expect.objectContaining({ text: CLOSE_FAILURE_TEXT }));
  } finally {
    jest.useRealTimers();
  }
});

it("treats a staging write refusal as a skip", async () => {
  update.mockRejectedValue(new MyBuildingsStagingWriteError());
  expect((await closeWorkRequestForDoneJob(conn, 5, log, ON)).result).toBe("skipped");
  expect(event).not.toHaveBeenCalled();
});

it("never throws when the database fails", async () => {
  run.mockRejectedValue(new Error("down"));
  await expect(closeWorkRequestForDoneJob(conn, 5, log, ON)).resolves.toEqual({ result: "failed" });
});
