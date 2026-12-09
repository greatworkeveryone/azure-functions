import { readAuthResults } from "./authResults";

describe("readAuthResults", () => {
  it("is empty and unrecorded for nothing", () => {
    expect(readAuthResults(null)).toMatchObject({ dmarc: null, recorded: false, spf: null });
    expect(readAuthResults("  ")).toMatchObject({ recorded: false });
  });
  it("reads SPF, DKIM and DMARC and the domains they speak for, ignoring comments", () => {
    const facts = readAuthResults(
      "Authentication-Results: spf=pass (sender IP is 1.2.3.4) smtp.mailfrom=a.com; dkim=pass (signature was verified) header.d=a.com; dmarc=pass action=none header.from=a.com; compauth=pass reason=100",
    );
    expect(facts).toMatchObject({ dkim: "pass", dkimDomain: "a.com", dmarc: "pass", dmarcFromDomain: "a.com", recorded: true, spf: "pass" });
  });
  it("reads fail, softfail and none", () => {
    const facts = readAuthResults("Authentication-Results: spf=softfail smtp.mailfrom=b.com; dkim=none; dmarc=fail action=oreject header.from=b.com");
    expect(facts).toMatchObject({ dkim: "none", dmarc: "fail", spf: "softfail" });
  });
  it("counts only the first Authentication-Results header: a fake one planted lower down is ignored", () => {
    const facts = readAuthResults("Authentication-Results: spf=fail; dkim=none; dmarc=fail header.from=x.com\nAuthentication-Results: dmarc=pass header.from=x.com");
    expect(facts.dmarc).toBe("fail");
  });
  it("reads a folded header across lines until the next header", () => {
    const facts = readAuthResults("Authentication-Results: spf=pass;\n dkim=pass header.d=a.com;\n dmarc=pass header.from=a.com\nX-Floorplan-Transport-TLS: no");
    expect(facts).toMatchObject({ dkim: "pass", dmarc: "pass", tls: false });
  });
  it("reads the internal-sender stamp", () => {
    expect(readAuthResults("X-MS-Exchange-Organization-AuthAs: Internal").internal).toBe(true);
    expect(readAuthResults("X-MS-Exchange-Organization-AuthAs: Anonymous").internal).toBe(false);
  });
  it("reads the captured extra lines", () => {
    const facts = readAuthResults(
      "Authentication-Results: dmarc=pass header.from=a.com\nX-Floorplan-Reply-To: x@evil.example, y@a.com\nX-Floorplan-DKIM-Domains: a.com mailer.net\nX-Floorplan-Received-SPF: softfail\nX-Floorplan-Transport-TLS: yes",
    );
    expect(facts).toMatchObject({ dkimSignatureDomains: ["a.com", "mailer.net"], receivedSpf: "softfail", replyTo: ["x@evil.example", "y@a.com"], tls: true });
  });
});
