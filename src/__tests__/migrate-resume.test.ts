import { failureAnnotation, withDatabaseResume } from "../migrate-resume";

const RESUMING =
  "Database 'staging-db' on server 'rp-sql' is not currently available. Please retry the connection later.";

describe("withDatabaseResume", () => {
  it("waits for a database that is resuming, then connects", async () => {
    const connect = jest
      .fn<Promise<string>, []>()
      .mockRejectedValueOnce(new Error(RESUMING))
      .mockRejectedValueOnce(new Error(RESUMING))
      .mockResolvedValue("connection");
    const wait = jest.fn<Promise<void>, [number]>().mockResolvedValue();
    const log = jest.fn();

    await expect(withDatabaseResume(connect, { log, wait, waitMs: 20_000 })()).resolves.toBe("connection");

    expect(connect).toHaveBeenCalledTimes(3);
    expect(wait).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledWith(20_000);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("attempt 1 of 9"));
  });

  it("does not retry any other failure", async () => {
    const connect = jest.fn<Promise<string>, []>().mockRejectedValue(new Error("Login failed for user"));
    const wait = jest.fn<Promise<void>, [number]>().mockResolvedValue();

    await expect(withDatabaseResume(connect, { wait })()).rejects.toThrow("Login failed for user");

    expect(connect).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it("gives up after the last attempt with the database's own message", async () => {
    const connect = jest.fn<Promise<string>, []>().mockRejectedValue(new Error(RESUMING));
    const wait = jest.fn<Promise<void>, [number]>().mockResolvedValue();

    await expect(withDatabaseResume(connect, { attempts: 3, wait })()).rejects.toThrow("not currently available");

    expect(connect).toHaveBeenCalledTimes(3);
    expect(wait).toHaveBeenCalledTimes(2);
  });
});

describe("failureAnnotation", () => {
  it("is one GitHub error line with the server name left out", () => {
    const line = failureAnnotation(`${RESUMING}\nrp-sql.database.windows.net refused 100% of sign-ins`);

    expect(line.startsWith("::error title=Migrations did not apply::")).toBe(true);
    expect(line).not.toContain("rp-sql");
    expect(line).not.toContain("\n");
    expect(line).toContain("%0A");
    expect(line).toContain("100%25");
  });

  it("leaves out the server, the database and the caller's address from a firewall refusal", () => {
    const line = failureAnnotation(
      "Cannot open server 'rp-sql' requested by the login. Client with IP address '203.0.113.7' is not allowed to access the server. Database 'staging-db' on server 'rp-sql' is not currently available.",
    );
    expect(line).not.toContain("rp-sql");
    expect(line).not.toContain("staging-db");
    expect(line).not.toContain("203.0.113.7");
    expect(line).toContain("is not allowed to access the server");
  });
});
