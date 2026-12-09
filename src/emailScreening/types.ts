// Inbound email screening (U4): the vocabulary. A screening is a risk level and the findings behind it.
// Findings carry a code from the fixed list below, a severity, and a short detail that deterministic code
// built from parsed facts (a host name, a file extension). No text a model wrote ever lands in a Finding.

export const RISK_LEVELS = ["clear", "caution", "danger"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

/** `info` never raises the level; it only appears under Details. */
export type FindingSeverity = "info" | "caution" | "danger";

export const FINDING_CODES = [
  "auth_dmarc_fail",
  "auth_spf_fail",
  "auth_not_verified",
  "auth_unsigned",
  "auth_not_recorded",
  "transport_unencrypted",
  "reply_to_differs",
  "reply_to_risky",
  "sender_lookalike",
  "sender_homoglyph",
  "sender_idn",
  "sender_ip_literal",
  "sender_hidden_characters",
  "display_name_impersonation",
  "display_name_address",
  "link_text_mismatch",
  "link_lookalike",
  "link_shortener",
  "link_raw_ip",
  "link_userinfo",
  "link_punycode",
  "link_odd_scheme",
  "link_unfamiliar",
  "link_hidden_characters",
  "attachment_risky",
  "attachment_macro",
  "attachment_archive",
  "attachment_web_page",
  "attachment_double_extension",
  "attachment_hidden_characters",
  "bank_details_present",
  "bank_details_change",
  "code_request",
  "code_present",
  "credential_request",
  "ai_instructions",
  "ai_instructions_strong",
  "reader_flagged",
  "screening_limit_reached",
  "tone_urgency_pressure",
  "tone_authority_claim",
  "tone_payment_redirection",
  "tone_secrecy_request",
  "tone_threat_or_penalty",
] as const;
export type FindingCode = (typeof FINDING_CODES)[number];

export interface Finding {
  code: FindingCode;
  /** Parsed facts only (a host, an extension), printable, at most DETAIL_MAX characters. Never model text. */
  detail: string | null;
  severity: FindingSeverity;
}

export const DETAIL_MAX = 200;
export const MAX_FINDINGS = 25;

export const TONE_LABELS = ["urgency_pressure", "authority_claim", "payment_redirection", "secrecy_request", "threat_or_penalty"] as const;
export type ToneLabel = (typeof TONE_LABELS)[number];

export type ToneStatus = "ok" | "unavailable" | "skipped";

/** What the screening is about: one stored email, with everything the rules read. */
export interface ScreeningInput {
  attachmentNames: readonly string[];
  /** The stored Authentication-Results text, with any X-Floorplan-* lines (src/email/headerFacts.ts). */
  authenticationResults: string | null;
  body: string | null;
  /** The stored body was cut to fit the reading limit (the start and the end were kept). */
  bodyTruncated?: boolean;
  fromAddress: string | null;
  fromName: string | null;
  /** AIParsedData.suspicious === true: the existing reader's own flag. Only the boolean is used. */
  readerSuspicious: boolean;
  senderAuthenticated: boolean | null;
  /** "graph" for mail read from the mailbox; anything else has a caller-supplied From. */
  source: string | null;
  subject: string | null;
}

export interface KnownParty {
  /** Lower-case registrable domains this party legitimately writes from. */
  domains: readonly string[];
  name: string;
}

/** What Floorplan knows about who the organisation deals with. */
export interface KnownWorld {
  /** Every domain on record: the organisation's own, contractors', tenants', staff. */
  domains: ReadonlySet<string>;
  /** The organisation's own mail domains. */
  orgDomains: ReadonlySet<string>;
  /** Staff and contractors by name, for display-name impersonation. */
  parties: readonly KnownParty[];
  /** Hosts a link may point to without comment (the sender's own domain is always allowed). */
  trustedLinkDomains: ReadonlySet<string>;
}

export interface RulesResult {
  findings: Finding[];
}

export interface ScreeningResult {
  findings: Finding[];
  level: RiskLevel;
  toneLabels: ToneLabel[];
  toneRefusal: string | null;
  toneStatus: ToneStatus;
}

export const RULES_VERSION = "screening-rules@2";
