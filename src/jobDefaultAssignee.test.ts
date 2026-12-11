/// <reference types="jest" />
jest.mock("./db", () => ({ executeQuery: jest.fn() }));
jest.mock("./raisedJobs", () => ({ resolveFacilitiesOwner: jest.fn() }));
jest.mock("./absenceCover/sendCover", () => ({ coverForSend: jest.fn().mockResolvedValue({ redirects: [], userIds: [] }) }));

import { departmentOfRole, isAssignedOutside } from "./jobAssigneeDepartments";
import { resolveDefaultAssignee } from "./jobDefaultAssignee";

const { executeQuery } = require("./db") as { executeQuery: jest.Mock };
const { resolveFacilitiesOwner } = require("./raisedJobs") as { resolveFacilitiesOwner: jest.Mock };
const conn = {} as never;
const input = (kind: string, buildingId: number | null = 5) => ({ buildingId, kind, today: "2026-12-11" });
const settingRows = (rows: object[], personRole = "facilities_manager") =>
  executeQuery.mockImplementation(async (_c: unknown, sql: string) => (/JobDefaultAssignees/.test(sql) ? rows : /AppUsers/.test(sql) ? [{ DisplayName: "Named Nina", Role: personRole }] : []));

beforeEach(() => {
  jest.clearAllMocks();
  resolveFacilitiesOwner.mockResolvedValue(null);
});

describe("departments", () => {
  it("maps roles and flags assignment outside the kind's department", () => {
    expect(departmentOfRole("cfo")).toBe("Accounts");
    expect(departmentOfRole("user")).toBe("Other");
    expect(isAssignedOutside("facilities", "accounts")).toBe(true);
    expect(isAssignedOutside("maintenance", "facilities_manager")).toBe(false);
    expect(isAssignedOutside("admin", "director")).toBe(false);
    expect(isAssignedOutside("admin", "facilities")).toBe(true);
  });
});

describe("resolveDefaultAssignee", () => {
  it("facilities: the building's allocated person first", async () => {
    settingRows([{ AssigneeUserId: 9, Kind: "facilities", Revision: 1, UseBuildingAllocation: true }]);
    resolveFacilitiesOwner.mockResolvedValueOnce({ name: "Terry", userId: 3 });
    expect(await resolveDefaultAssignee(conn, input("facilities"))).toEqual({ name: "Terry", source: "allocation", userId: 3 });
  });
  it("facilities: the named person when nobody is allocated", async () => {
    settingRows([{ AssigneeUserId: 9, Kind: "facilities", Revision: 1, UseBuildingAllocation: true }]);
    expect(await resolveDefaultAssignee(conn, input("facilities"))).toEqual({ name: "Named Nina", source: "named", userId: 9 });
  });
  it("skips a named person who can no longer open jobs, falling through to the manager", async () => {
    settingRows([{ AssigneeUserId: 9, Kind: "maintenance", Revision: 1, UseBuildingAllocation: false }], "user");
    resolveFacilitiesOwner.mockResolvedValue({ name: "Manager", userId: 4 });
    expect(await resolveDefaultAssignee(conn, input("maintenance"))).toEqual({ name: "Manager", source: "fallback", userId: 4 });
  });
  it("maintenance: the named person, not the allocation, unless the setting asks", async () => {
    settingRows([{ AssigneeUserId: 9, Kind: "maintenance", Revision: 1, UseBuildingAllocation: false }]);
    resolveFacilitiesOwner.mockResolvedValue({ name: "Terry", userId: 3 });
    expect((await resolveDefaultAssignee(conn, input("maintenance")))?.userId).toBe(9);
    settingRows([{ AssigneeUserId: 9, Kind: "maintenance", Revision: 1, UseBuildingAllocation: true }]);
    expect((await resolveDefaultAssignee(conn, input("maintenance")))?.userId).toBe(3);
  });
  it("admin: the named person; never the building allocation", async () => {
    settingRows([{ AssigneeUserId: 9, Kind: "admin", Revision: 1, UseBuildingAllocation: true }]);
    resolveFacilitiesOwner.mockResolvedValue({ name: "Terry", userId: 3 });
    expect((await resolveDefaultAssignee(conn, input("admin")))?.userId).toBe(9);
  });
  it("falls back to a facilities manager, then to nobody", async () => {
    settingRows([]);
    resolveFacilitiesOwner.mockResolvedValue({ name: "Manager", userId: 4 });
    expect(await resolveDefaultAssignee(conn, input("maintenance"))).toEqual({ name: "Manager", source: "fallback", userId: 4 });
    resolveFacilitiesOwner.mockResolvedValue(null);
    expect(await resolveDefaultAssignee(conn, input("maintenance"))).toBeNull();
  });
  it("reads a missing settings table as no setting", async () => {
    executeQuery.mockRejectedValue(new Error("Invalid object name"));
    expect(await resolveDefaultAssignee(conn, input("facilities"))).toBeNull();
  });
});
