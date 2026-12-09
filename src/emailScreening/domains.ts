// Domain handling for screening, in plain code. Nothing here resolves a name or opens a connection:
// a host is only ever a string to compare. `node:url`'s domainToASCII/domainToUnicode do the punycode work.

import { domainToASCII, domainToUnicode } from "node:url";
import { editDistance, normalise, scriptsOf, stripInvisible } from "./text";

/** Two-label public suffixes the registrable-domain rule must know about (the organisation trades in Australia). */
const TWO_LABEL_SUFFIXES = new Set([
  "com.au", "net.au", "org.au", "edu.au", "gov.au", "asn.au", "id.au", "csiro.au",
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "co.nz", "org.nz", "net.nz", "govt.nz", "ac.nz",
  "co.jp", "com.sg", "com.hk", "com.cn", "com.br", "co.za", "co.in", "com.my", "com.ph", "co.id",
]);

/** Services that give anyone a mailbox: a name on one of these says nothing about who wrote the mail. */
export const FREE_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "hotmail.com.au", "live.com", "live.com.au", "msn.com",
  "yahoo.com", "yahoo.com.au", "ymail.com", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com",
  "pm.me", "gmx.com", "gmx.net", "mail.com", "zoho.com", "bigpond.com", "bigpond.net.au", "optusnet.com.au", "tpg.com.au", "iinet.net.au",
]);

/** Link shorteners hide where a link goes. */
export const SHORTENER_DOMAINS: ReadonlySet<string> = new Set([
  "bit.ly", "tinyurl.com", "t.co", "goo.gl", "ow.ly", "is.gd", "buff.ly", "rebrand.ly", "cutt.ly", "tiny.cc", "shorturl.at",
  "lnkd.in", "rb.gy", "t.ly", "s.id", "bl.ink", "v.gd", "clck.ru", "qrco.de", "x.co", "adf.ly", "shorte.st", "trib.al", "soo.gd",
  "tr.ee", "short.io", "linktr.ee", "urlz.fr", "han.gl", "u.to", "1url.com", "snip.ly", "smarturl.it", "amzn.to", "fb.me", "wp.me",
]);

export interface ParsedAddress {
  domain: string;
  local: string;
}

/** The address inside "Name <a@b.c>" or a bare "a@b.c": lower-case, invisible characters removed. Null when there is none. */
export function parseAddress(raw: string | null | undefined): ParsedAddress | null {
  if (!raw) return null;
  const text = stripInvisible(raw).trim();
  const angled = /<([^<>]+)>/.exec(text)?.[1] ?? text;
  const at = angled.lastIndexOf("@");
  if (at <= 0 || at === angled.length - 1) return null;
  const domain = angled.slice(at + 1).trim().replace(/\.$/, "").toLowerCase();
  const local = angled.slice(0, at).trim().replace(/^"|"$/g, "").toLowerCase();
  return domain === "" || /\s/.test(domain) ? null : { domain, local };
}

export const isIpv4 = (host: string): boolean => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host);
export const isIpv6 = (host: string): boolean => /^\[?[0-9a-f:]*:[0-9a-f:.]*\]?$/i.test(host) && host.includes(":");
export const isIpHost = (host: string): boolean => isIpv4(host) || isIpv6(host) || /^\[.*\]$/.test(host);

/** The ASCII (punycode) form of a host. Empty when it cannot be one. */
export function asciiHost(host: string): string {
  const stripped = stripInvisible(host).trim().replace(/\.$/, "").toLowerCase();
  return stripped === "" ? "" : domainToASCII(stripped);
}

/** The Unicode form of a host, as a browser would show it. */
export function unicodeHost(host: string): string {
  const ascii = asciiHost(host);
  return ascii === "" ? "" : domainToUnicode(ascii);
}

export const hasPunycode = (host: string): boolean => asciiHost(host).split(".").some((label) => label.startsWith("xn--"));

/** Registrable domain (the name a person registered): the last two labels, or three under a known two-label suffix. */
export function registrableDomain(host: string): string {
  const labels = asciiHost(host).split(".").filter((l) => l !== "");
  if (labels.length <= 2) return labels.join(".");
  const lastTwo = labels.slice(-2).join(".");
  return TWO_LABEL_SUFFIXES.has(lastTwo) ? labels.slice(-3).join(".") : lastTwo;
}

/** True when `host` is `domain` or a subdomain of it. */
export function isWithin(host: string, domain: string): boolean {
  const h = asciiHost(host);
  const d = asciiHost(domain);
  return h !== "" && d !== "" && (h === d || h.endsWith(`.${d}`));
}

/** The domain without its public suffix: "randazzo.properties" is "randazzo"; "smith.com.au" is "smith". */
function core(domain: string): string {
  const reg = registrableDomain(domain);
  const labels = reg.split(".");
  const suffixLabels = TWO_LABEL_SUFFIXES.has(labels.slice(-2).join(".")) ? 2 : 1;
  return labels.slice(0, Math.max(1, labels.length - suffixLabels)).join("");
}

/** Letters and digits that read alike collapse to one: the comparison form for look-alike checks. */
export function skeleton(text: string): string {
  return normalise(text)
    .replace(/[-_.]/g, "")
    .replace(/rn/g, "m")
    .replace(/vv/g, "w")
    .replace(/[1il|]/g, "l")
    .replace(/0/g, "o")
    .replace(/5/g, "s");
}

export type LookalikeKind = "homoglyph" | "embedded_in_subdomains" | "near_miss" | "contains_name";
export interface Lookalike {
  kind: LookalikeKind;
  /** The known registrable domain being imitated. */
  of: string;
}

/**
 * Whether `host` imitates a known domain without being it. A host that is, or is within, a known domain is
 * not a look-alike. Order matters: the most telling kind is returned.
 *  - homoglyph: the same once look-alike letters are folded (rnicrosoft, randazzo.propertles, Cyrillic a)
 *  - embedded_in_subdomains: the known name appears as labels in front of someone else's domain
 *      (randazzo.properties.evil.com)
 *  - near_miss: one or two letters away from a known name
 *  - contains_name: someone else's domain that carries the known name inside a longer one (randazzo-properties-login.com)
 */
export function lookalikeOf(host: string, known: Iterable<string>): Lookalike | null {
  const ascii = asciiHost(host);
  if (ascii === "") return null;
  const reg = registrableDomain(ascii);
  const knownList = [...known].map((k) => registrableDomain(k)).filter((k) => k !== "");
  if (knownList.some((k) => reg === k)) return null;

  const regSkeleton = skeleton(unicodeHost(reg));
  const regCore = skeleton(unicodeHost(core(reg)));
  for (const k of knownList) {
    if (regSkeleton === skeleton(k) || (regCore !== "" && regCore === skeleton(k.split(".").join("")))) return { kind: "homoglyph", of: k };
  }
  for (const k of knownList) {
    if (ascii.includes(`${k}.`) || ascii.includes(`.${k}`)) {
      const at = ascii.indexOf(k);
      const before = at === 0 || ascii[at - 1] === ".";
      const after = ascii.slice(at + k.length)[0] === ".";
      if (before && after) return { kind: "embedded_in_subdomains", of: k };
    }
  }
  for (const k of knownList) {
    const kCore = skeleton(core(k));
    if (kCore.length < 5 || regCore.length < 5) continue;
    const allowed = kCore.length >= 10 ? 2 : 1;
    if (editDistance(regCore, kCore) <= allowed) return { kind: "near_miss", of: k };
  }
  for (const k of knownList) {
    const kCore = skeleton(core(k));
    if (kCore.length >= 6 && regCore.includes(kCore) && regCore !== kCore) return { kind: "contains_name", of: k };
  }
  return null;
}

export interface HostScripts {
  /** Letters from more than one script in the same name part: the homoglyph signature. */
  mixed: boolean;
  /** Any letter outside basic Latin. */
  nonLatin: boolean;
}

/** Scripts across each label of the Unicode form of a host. */
export function hostScripts(host: string): HostScripts {
  let mixed = false;
  let nonLatin = false;
  for (const label of unicodeHost(host).split(".")) {
    const scripts = scriptsOf(label);
    if (scripts.size > 1) mixed = true;
    if ([...scripts].some((s) => s !== "latin")) nonLatin = true;
  }
  // A whole name that mixes scripts across labels (Latin name, Cyrillic suffix) is as suspect as one label that does.
  const all = scriptsOf(unicodeHost(host).replace(/\./g, ""));
  if (all.size > 1) mixed = true;
  return { mixed, nonLatin };
}
