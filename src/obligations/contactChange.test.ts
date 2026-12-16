/// <reference types="jest" />
// The confirmer of a changed contractor email or ABN is shown what it was and what it is. The old value comes
// from the stored ledger snapshots, never from a request, and only a person who may confirm is given it.

import { world, viewerOf } from "../__tests__/fixtures/obligationsWorld";
import { contactChangeFromLedger } from "../contractorContactHold";
import { approvalsSource, type ApprovalFacts } from "./sources/approvals";

jest.mock("@azure/functions", () => ({ ...jest.requireActual("@azure/functions"), app: { http: jest.fn(), timer: jest.fn() } }));

const CURRENT = { ABN: "11 222 333 444", EmailAddress: "new@acme.test" };
const before = (email: string | null, abn: string | null) => JSON.stringify({ ABN: abn, EmailAddress: email, PhoneNumber: "1" });

describe("contactChangeFromLedger", () => {
  it("takes the old value from the first snapshot since the last confirmation", () => {
    const first = before("old@acme.test", "11 222 333 444");
    const second = before("mid@acme.test", "11 222 333 444");
    expect(contactChangeFromLedger(CURRENT, [first, second])).toEqual({ email: { now: "new@acme.test", was: "old@acme.test" } });
  });
  it("leaves an unchanged field out, and reads an empty old value as null", () => {
    expect(contactChangeFromLedger(CURRENT, [before(null, "99")])).toEqual({ abn: { now: "11 222 333 444", was: "99" }, email: { now: "new@acme.test", was: null } });
    expect(contactChangeFromLedger(CURRENT, [before(" NEW@acme.test ", "11 222 333 444")])).toBeNull();
  });
  it("gives nothing when the ledger has no evidence for a field", () => {
    expect(contactChangeFromLedger(CURRENT, [JSON.stringify({ EmailAddress: "old@acme.test" })])).toEqual({ email: { now: "new@acme.test", was: "old@acme.test" } });
    expect(contactChangeFromLedger(CURRENT, [null, "not json"])).toBeNull();
  });
});

describe("the My work row", () => {
  const withHistory = () => {
    const { ctx, sources } = world();
    const entry = sources.find((source) => source.adapter === approvalsSource)!;
    const facts = entry.facts as ApprovalFacts;
    facts.contacts = facts.contacts.map((row) => ({ ...row, ABN: "11 222 333 444", EmailAddress: "new@acme.test" }));
    facts.contactHistory = [{ Before: before("old@acme.test", "11 222 333 444"), SubjectId: "1" }];
    return { ctx, facts };
  };
  const row = (role: string) => {
    const { ctx, facts } = withHistory();
    return approvalsSource.derive(facts, viewerOf(role), ctx).find((item) => item.id === "contractor_contact:1");
  };

  it("carries was and now to a person who may confirm", () => {
    expect(row("accounts_manager")?.contactChange).toEqual({ email: { now: "new@acme.test", was: "old@acme.test" } });
  });
  it("carries nothing to the editor waiting on a second person", () => {
    const item = row("accounts");
    expect(item?.canAct).toBe(false);
    expect(item?.contactChange).toBeUndefined();
  });
  it("carries nothing to a role that sees no such row", () => {
    expect(row("facilities")).toBeUndefined();
  });
});
