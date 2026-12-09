// What an email asks the reader to do with a code, a password or a bank account. Plain patterns over
// normalised text (look-alike letters folded, invisible characters out). These are the signs of a
// sign-in or one-time-code intercept (someone relaying a code, or tricking the reader into approving a
// prompt), of credential phishing, and of a change of bank details.

import { normaliseLine } from "./text";

const CODE_WORD = String.raw`(?:verification|security|authentication|authenticator|one[- ]?time|login|log-in|sign[- ]?in|access|confirmation|passcode|pass[- ]?code|mfa|2fa|otp|sms|text message|reset)\s*(?:code|number|pin|passcode|token|password)?`;
const SEND_VERB = String.raw`(?:send|reply with|reply|read out|read|tell|give|provide|share|forward|enter|type|confirm|relay|text|call out|quote|supply)`;

const CODE_REQUEST: RegExp[] = [
  new RegExp(String.raw`\b${SEND_VERB}\b[^.\n]{0,50}\b(?:the |that |your |this |me the |us the |me |us )?${CODE_WORD}\b`),
  new RegExp(String.raw`\b(?:what|which)\b[^.\n]{0,30}\b(?:code|passcode|pin)\b[^.\n]{0,30}\b(?:received|got|sent|see|get|shows?)\b`),
  /\b(?:approve|accept|allow|confirm|authori[sz]e|tap|press|click)\b[^.\n]{0,40}\b(?:sign[- ]?in|log[- ]?in|login|prompt|notification|request|authenticator|push|number match|verification)\b/,
  /\b(?:code|passcode|pin)\b[^.\n]{0,40}\b(?:just|has been|was|were)\s+(?:sent|texted|emailed|delivered)\b[^.\n]{0,60}\b(?:send|reply|read|tell|give|forward)\b/,
  /\b(?:reply|respond|text|call)\b[^.\n]{0,40}\bwith\b[^.\n]{0,20}\b(?:the |that |your )?(?:\d[- ]?digit|six[- ]digit|6[- ]digit)\b/,
];

const CODE_REQUEST_EXTRA: RegExp[] = [
  /\b(?:read|send|tell|give|provide|share|forward|reply with|relay|read back)\b[^.\n]{0,50}\b(?:code|passcode|pin)\b[^.\n]{0,50}\b(?:received|texted|sms|just sent|sent to you|came through|got|you get|you receive|on your phone|by text)\b/,
  /\b(?:code|passcode|pin)\b[^.\n]{0,40}\b(?:you received|you got|sent to you|texted to you|came through)\b[^.\n]{0,40}\b(?:read|send|tell|give|forward|reply|share)\b/,
];

const CODE_PRESENT: RegExp[] = [
  new RegExp(String.raw`\b${CODE_WORD}\b[^.\n]{0,25}(?:is|:|=|-)\s*\d{4,8}\b`),
  /\b\d{6,8}\b[^.\n]{0,25}\b(?:is your|is the|as your)\b[^.\n]{0,20}\b(?:code|passcode|pin|verification)\b/,
  /\bdo\s*not\s*share\s+(?:this|the|your)\s+(?:code|passcode|pin)\b/,
];

const CREDENTIAL: RegExp[] = [
  /\b(?:enter|confirm|verify|update|re-?enter|provide|send|reply with|share|type)\b[^.\n]{0,30}\b(?:your |the |account )?(?:password|passphrase|login details|log-in details|credentials|sign[- ]?in details|username and password)\b/,
  /\b(?:your|the)\s+(?:microsoft|office|365|outlook|email|e-mail|mailbox|account|password|sharepoint|onedrive)\b[^.\n]{0,40}\b(?:expire[sd]?|expiring|suspended|locked|disabled|deactivated|terminated|compromised|full|storage|quota|limit exceeded|at risk)\b/,
  /\b(?:sign[- ]?in|log[- ]?in|login)\b[^.\n]{0,30}\b(?:to|and)\b[^.\n]{0,30}\b(?:view|open|access|review|download|see|read|keep|restore|verify|unlock|secure)\b/,
  /\bverify\s+(?:your\s+)?(?:identity|account|email|mailbox|credentials)\b/,
];

const BANK_CHANGE: RegExp[] = [
  /\b(?:new|changed|updated|different|revised|alternative|alternate|temporary|replacement)\s+(?:bank|banking|payment|account|remittance|eft)\s*(?:details?|information|account|number|instructions?|particulars)?\b/,
  /\b(?:change|changes|changed|update|updated|updating|changing|amend(?:ed)?|switch(?:ed)?|moved?)\b[^.\n]{0,30}\b(?:bank|banking|payment|remittance|eft)\b[^.\n]{0,15}\b(?:details?|account|information|instructions?|particulars)\b/,
  /\b(?:bank|banking|payment|remittance|eft)\s+(?:details?|account|information)\b[^.\n]{0,30}\b(?:have|has)\s+(?:changed|been\s+(?:changed|updated)|moved)\b/,
  /\b(?:please\s+)?(?:pay|deposit|transfer|send\s+(?:the\s+)?(?:payment|funds|money))\b[^.\n]{0,40}\b(?:to|into)\b[^.\n]{0,20}\b(?:the\s+)?(?:new|following|below|updated|this)\s+(?:bank\s+)?account\b/,
  /\bno\s+longer\s+(?:use|accept|valid|active|in\s+use)\b[^.\n]{0,40}\b(?:bank|account|details)\b/,
];

const BSB_RE = /\bbsb\b[^0-9\n]{0,15}\d{3}[\s-]?\d{3}\b/;
const ACCOUNT_RE = /\b(?:acc(?:ount|t)?|a\/c)\s*(?:no\.?|number|#|num)?\s*[:#-]?\s*\d[\d\s-]{5,13}\d\b/;
const IBAN_RE = /\b[a-z]{2}\d{2}[a-z0-9]{4}\d{7}[a-z0-9]{0,16}\b/;

const anyOf = (patterns: readonly RegExp[], text: string): boolean => patterns.some((p) => p.test(text));

export interface RequestFacts {
  /** Asks the reader to hand over or read out a code, or approve a sign-in prompt. */
  codeRequest: boolean;
  /** A one-time code is sitting in the text (someone, somewhere, triggered a sign-in). */
  codePresent: boolean;
  /** Asks for a password, or says an account will be shut unless the reader signs in. */
  credentialRequest: boolean;
  /** BSB and account number, or an IBAN, written in the text. */
  bankDetailsPresent: boolean;
  /** Says bank details have changed, or to pay into a new account. */
  bankChange: boolean;
}

export function readRequests(texts: readonly (string | null | undefined)[]): RequestFacts {
  const text = texts.map((t) => (t ? normaliseLine(t) : "")).join("\n");
  return {
    bankChange: anyOf(BANK_CHANGE, text),
    bankDetailsPresent: BSB_RE.test(text) || ACCOUNT_RE.test(text) || IBAN_RE.test(text),
    codePresent: anyOf(CODE_PRESENT, text),
    codeRequest: anyOf(CODE_REQUEST, text) || anyOf(CODE_REQUEST_EXTRA, text),
    credentialRequest: anyOf(CREDENTIAL, text),
  };
}
