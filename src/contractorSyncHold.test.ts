/// <reference types="jest" />
import { unsentEditFields } from "./contractorSyncHold";

const row = (before: object, after: object, pushed?: boolean) => ({ Before: JSON.stringify(before), After: JSON.stringify(after), Computed: pushed === undefined ? null : JSON.stringify({ myBuildingsPushed: pushed }) });
const FIELDS = ["PhoneNumber", "EmailAddress"];

it("holds only the fields an unsent edit changed", () => {
  expect([...unsentEditFields([row({ PhoneNumber: "1", EmailAddress: "a" }, { PhoneNumber: "2", EmailAddress: " a " }, false)], FIELDS)]).toEqual(["PhoneNumber"]);
});
it("a later pushed edit settles earlier unsent ones; an older row without the fact holds nothing", () => {
  expect(unsentEditFields([row({ PhoneNumber: "1" }, { PhoneNumber: "2" }, false), row({ PhoneNumber: "2" }, { PhoneNumber: "3" }, true)], FIELDS).size).toBe(0);
  expect(unsentEditFields([row({ PhoneNumber: "1" }, { PhoneNumber: "2" })], FIELDS).size).toBe(0);
});
