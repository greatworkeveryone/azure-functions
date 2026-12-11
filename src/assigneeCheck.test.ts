/// <reference types="jest" />
// A job goes only to someone active who has signed in; the picker hides the rest, this holds. DB mocked.
import { assigneeRefusal } from "./assigneeCheck";
import { executeQuery } from "./db";

jest.mock("./db", () => ({ executeQuery: jest.fn() }));

const query = jest.mocked(executeQuery);
const connection = { id: "connection" } as unknown as Parameters<typeof assigneeRefusal>[0];

beforeEach(() => query.mockReset());

it("accepts a signed-in, active person, asking for that person by id", async () => {
  query.mockResolvedValue([{ DisplayName: "Fran", Role: "facilities" }]);

  await expect(assigneeRefusal(connection, 7)).resolves.toBeNull();
  const [, sql, params] = query.mock.calls[0];
  expect(sql).toMatch(/FROM dbo\.AppUsers WHERE UserID = @UserID AND IsActive = 1 AND EntraOid IS NOT NULL/);
  expect(params).toEqual([expect.objectContaining({ name: "UserID", value: 7 })]);
});

it("refuses an invitee who has never signed in, or an account that is off, in words", async () => {
  query.mockResolvedValue([]);

  await expect(assigneeRefusal(connection, 21)).resolves.toEqual({
    code: "assignee_not_active",
    error: expect.stringMatching(/haven't signed in to Floorplan yet/),
  });
});

it("refuses a person whose role cannot open jobs, by name", async () => {
  query.mockResolvedValue([{ DisplayName: "Pat Plain", Role: "user" }]);
  await expect(assigneeRefusal(connection, 4)).resolves.toEqual({ code: "assignee_cannot_view_jobs", error: "Pat Plain can't see jobs in Floorplan, so they can't be assigned one." });
  query.mockResolvedValue([{ DisplayName: "Nobody", Role: null }]);
  await expect(assigneeRefusal(connection, 5)).resolves.toMatchObject({ code: "assignee_cannot_view_jobs" });
});

it("accepts every role that can view jobs", async () => {
  for (const Role of ["facilities", "facilities_manager", "accounts", "accounts_manager", "director", "admin"]) {
    query.mockResolvedValue([{ DisplayName: "X", Role }]);
    await expect(assigneeRefusal(connection, 1)).resolves.toBeNull();
  }
});
