// SES-8: a failure fetching Microsoft's signing keys is a 503, an invalid or expired token stays a 401.
import { errors, generateKeyPair, SignJWT } from "jose";
import type { KeyLike } from "jose";
import type { HttpRequest } from "@azure/functions";

let publicKey: KeyLike;
let privateKey: KeyLike;
let keyLookup: () => Promise<KeyLike>;

jest.mock("jose", () => {
  const actual = jest.requireActual("jose");
  return { ...actual, createRemoteJWKSet: () => async () => keyLookup() };
});
jest.mock("./db", () => ({ closeConnection: jest.fn(), createServiceConnection: jest.fn().mockResolvedValue({}), executeQuery: jest.fn().mockResolvedValue([]) }));

import { KeyFetchError, verifyEntraToken, verifyEntraTokenStrict } from "./jwt";
import { rolesForRequest, requireRole, AppRole } from "./auth";

const TENANT = "tenant-1";
const AUD = "https://database.windows.net/";
const SAVED = { ...process.env };

function mint(opts: { aud?: string; exp?: string } = {}): Promise<string> {
  return new SignJWT({ oid: "o1" })
    .setProtectedHeader({ alg: "RS256" })
    .setAudience(opts.aud ?? AUD)
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setExpirationTime(opts.exp ?? "5m")
    .sign(privateKey);
}
const req = (token: string) => ({ headers: { get: (k: string) => (k.toLowerCase() === "authorization" ? `Bearer ${token}` : null) } }) as unknown as HttpRequest;

beforeAll(async () => {
  ({ publicKey, privateKey } = await generateKeyPair("RS256"));
});
beforeEach(() => {
  process.env.GRAPH_TENANT_ID = TENANT;
  delete process.env.DEV_ROLE_OVERRIDE_ENABLED;
  keyLookup = async () => publicKey;
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterAll(() => {
  process.env = SAVED;
});

describe("key fetch failure is not a verdict on the token", () => {
  it.each([
    ["a JWKS timeout", () => new errors.JWKSTimeout()],
    ["a network error with a code", () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })],
    ["a non-200 from the key endpoint", () => new errors.JOSEError("Expected 200 OK from the JSON Web Key Set HTTP response")],
  ])("throws KeyFetchError on %s (strict) and still returns null from the plain verifier", async (_n, make) => {
    keyLookup = async () => {
      throw make();
    };
    const token = await mint();
    await expect(verifyEntraTokenStrict(token, AUD)).rejects.toBeInstanceOf(KeyFetchError);
    expect(await verifyEntraToken(token, AUD)).toBeNull();
  });

  it("requireRole answers 503 with Retry-After when the keys cannot be fetched", async () => {
    keyLookup = async () => {
      throw new errors.JWKSTimeout();
    };
    const res = await requireRole(req(await mint()), [AppRole.ADMIN]);
    expect(res?.status).toBe(503);
    expect(res?.headers).toMatchObject({ "Retry-After": "1" });
    expect(await rolesForRequest(req(await mint()))).toEqual([]);
    await expect(rolesForRequest(req(await mint()), { throwOnKeyFetch: true })).rejects.toBeInstanceOf(KeyFetchError);
  });

  it.each([
    ["an expired token", () => mint({ exp: "-1m" }) ],
    ["a wrong audience", () => mint({ aud: "someone-else" })],
    ["a garbage token", async () => "not.a.jwt"],
  ])("keeps %s a 401", async (_n, make) => {
    const res = await requireRole(req(await make()), [AppRole.ADMIN]);
    expect(res?.status).toBe(401);
  });

  it("keeps an unexpected error without a network code a 401", async () => {
    keyLookup = async () => {
      throw new TypeError("something else");
    };
    expect((await requireRole(req(await mint()), [AppRole.ADMIN]))?.status).toBe(401);
  });

  it("keeps an unknown key id a 401, so a forged token cannot cause a 503", async () => {
    keyLookup = async () => {
      throw new errors.JWKSNoMatchingKey();
    };
    const res = await requireRole(req(await mint()), [AppRole.ADMIN]);
    expect(res?.status).toBe(401);
  });
});
