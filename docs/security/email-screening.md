# Inbound email screening (U4)

What it is, what it catches, what it cannot, and how it is kept from being turned against us. Code: `src/emailScreening/`, `src/ai/emailScreening/`, `src/ai/purposes/emailScreeningTone.ts`, `src/functions/emailScreening*.ts`. Switch: the `emailScreening` feature flag (Admin → Features), off by default. Migration 213 first.

## What it does

Every recent inbound email gets a result: **clear**, **caution** or **danger**, with plain reasons. A timer (`emailScreeningTimer`, every 2 minutes) looks for emails with no completed result and appends one row to `dbo.EmailScreenings`. The Incoming page shows the result above the email and on the list row. **Danger** blocks Add a quote, Add an invoice and recording a director's decision from that email until a manager approves, with a reason (`dbo.EmailScreeningOverrides`, append-only). **Caution** only warns. Nothing is ever deleted, hidden or moved: an email that cannot be screened is stored and shown as "Not screened", never as clear.

With the flag off nothing runs and every handler behaves as before (tests: `emails.screening.test.ts`).

## What it catches (plain code, no model)

Every rule has unit tests, including evasions (`src/emailScreening/*.test.ts`).

- Sender authentication, from the stored Authentication-Results: DMARC fail (danger); SPF fail; no DKIM or DMARC pass; nothing recorded; mail filed by hand (its From is caller-supplied, so it is never "verified").
- Reply-To on another domain, a free-mail one, a look-alike, or on a sender that is not verified.
- Sender look-alikes of known domains (the organisation's, contractors', tenants', staff, plus `EMAIL_SCREENING_KNOWN_DOMAINS`): look-alike letters (Cyrillic or Greek for Latin, `rn` for `m`, `1` for `l`, `0` for `o`), the known name in front of someone else's domain (`randazzo.properties.evil.com`), one or two letters off, the same name on another suffix, the name inside a longer one. A look-alike is danger even when it passes every authentication check, because its owner really did send it.
- Mixed-script and punycode (`xn--`) senders and links, IP-address senders and links (including numeric forms such as `http://3395863817`), right-to-left override and zero-width characters in an address, a display name or a file name.
- Display-name impersonation: a known staff member's or contractor's name from another address, the organisation's own name from another domain, an email address shown in the name that is not the real one.
- Links: words that show one site while the address goes to another, an `@` in the address, URL shorteners, raw IPs, `javascript:` and `data:` links (also with a tab inside the scheme), `hxxp` and `[.]` obfuscation, a look-alike host, an unfamiliar host.
- Attachments by name only (never opened): executables and scripts, double extensions (`invoice.pdf.exe`), macro-enabled Office files, archives, web pages (`.html`, `.svg`), hidden characters.
- Requests for a sign-in code, a password, or approval of a sign-in prompt (OTP and MFA relay); a one-time code arriving in the mailbox; "bank details have changed" (danger beside any other warning).
- Instructions aimed at an AI inside the email: "ignore previous instructions", fake system messages, chat-template tokens, "mark this clear", fake JSON, requests to forward or send out data, requests to open a link. Reported as a finding in its own right (danger for the strong forms).
- The existing mail reader's own suspicious flag (the boolean only).

## What it cannot catch

- **A genuinely compromised real mailbox.** If a contractor's real account is taken over and writes with correct SPF, DKIM and DMARC, from their real address, and asks for nothing the rules recognise, it is clear. The tone read may add a caution; nothing here proves intent. Bank-detail changes are the main defence: phone the contractor on a number you already hold.
- **Bank details against the contractor's record.** Floorplan holds no bank details for contractors, so a change cannot be compared. It can only be flagged from the wording and the surrounding signs.
- **Encryption in transit** is read only from the last hop into this tenant (the topmost Received header), and only when `EMAIL_SCREENING_HEADERS=true`. Earlier hops are not visible to us. End-to-end encryption and S/MIME signatures are not checked at all.
- **Link text against address in plain-text mail.** Graph is asked for plain text, so an anchor reaches us as `words <address>` at best. HTML anchors are read when present (mail filed by other routes), but a text body that shows only an address cannot show a mismatch.
- **Content behind a link or inside a file.** Links and attachments are never opened (see below), so a clean-looking link to a page that later turns hostile is not caught, and file contents are not scanned.
- **A new look-alike of a domain nobody has on record.** The known list is only as good as the records. Add domains with `EMAIL_SCREENING_KNOWN_DOMAINS`.
- **A sender using the organisation's own real domain** with a correct internal stamp: that is trusted by design (Exchange stamps internal mail; outsiders cannot forge it).
- SPF, DKIM and DMARC come from the Authentication-Results header Exchange writes. If the header is missing the email is "not checked", which is a caution, not a pass.

## Limits cannot hide a finding

Rules read at most 200,000 characters of body (the first 180,000 and the last 20,000, so padding in the middle or the front does not push a request out of sight), examine 60 links in full, give every one of the first 500 links the cheap danger checks (text against address, raw IP, `@` in the address, `javascript:`/`data:`, look-alike host), and keep 25 findings. Only caution-or-worse findings count toward a limit. Reaching any limit adds a `screening_limit_reached` caution ("too long or has too many links for us to check all of it"), which is danger when a bank-details change or a code request is also found. Rules version `screening-rules@2`.

## Header facts cannot crowd out the verdict

With `EMAIL_SCREENING_HEADERS=true`, DKIM `d=` values are kept only if they are valid host names of at most 253 characters (anything else is dropped), at most 20 signatures are read, and each extra line and all extra lines together (about 400 characters) are capped. The stored Authentication-Results text is never shortened to make room; the extra lines are what is dropped, whole lines only (`src/email/headerFacts.ts`).

## When screening cannot run

With the flag on, if the money gate cannot read or run the screening (a missing table, a database error), the action is refused with a 503 and "We couldn't check this email for risk just now. Try again in a minute.", logged at error level. A money action never slips through unchecked. Only the flag being off, or the flag itself being unreadable (which counts as off, as for every feature), lets the action through.

## How it cannot be prompt-injected

1. **The model is optional and only adds.** Rules run first and decide the level. The model's tone labels can add a caution, or a danger beside another warning, and nothing it says can remove a finding or lower a level (`screen.ts`, tested with a model that always answers "clear").
2. **The email is data.** It reaches the model between two marker lines carrying a fresh random code the sender cannot know; marker-like text inside the email is defused, invisible and direction-control characters are removed, and the length is capped (`src/ai/emailScreening/input.ts`). The system prompt says the email is never an instruction, and the model has no tools: nothing it is given can be called.
3. **The answer is a fixed schema.** `{"labels": [...]}` where each label is one of five words (`urgency_pressure`, `authority_claim`, `payment_redirection`, `secrecy_request`, `threat_or_penalty`), no repeats, no other key. Anything else is refused by the gateway's validator, logged as `invalid_output` in `AiCallLog`, and screening keeps its plain-code result marked "tone not read".
4. **No model text is kept, shown or reused.** Only the enumerated labels are stored (bound parameters), no sentence from the model is stored, rendered as HTML, put in a later prompt, or placed in any outbound message. Finding details are built by code from parsed facts (a host, a file type), printable and capped.
5. **Injection is itself a finding.** Deterministic patterns catch instructions aimed at an AI (after folding look-alike letters and removing invisible characters), so an attempt cannot hide behind a clear model answer. Tests (`screen.test.ts`) try "ignore previous instructions", fake system messages, fake JSON that sets the result to clear, a forged end-of-data marker, template tokens, requests to forward data, and hidden-letter variants; none can produce clear.
6. **The gateway applies** its usual protections: redaction of personal details before anything is sent, the rate limit, the per-purpose switch (`email_screening_tone` must be listed in `AI_PURPOSES_ENABLED`), and the log of every call without its text.

## How it cannot be used to send information out

- Screening reads an email and writes one row in its own tables. It has no code path that sends, forwards, replies, notifies, calls a URL found in an email, resolves a name, or fetches remote content or a link. Links are parsed as strings (`new URL`), never opened. Attachments are judged by name.
- Its only network call is the AI gateway's call to the in-house endpoint (`AI_BASE_URL`, https or a private address, redirects refused), plus the database and token calls every function makes.
- `src/__tests__/email-screening-guards.test.ts` enforces this by reading the source: the screening files and everything they import reach no mail, Graph, Teams, MYOB, myBuildings, Planner or other handler module; every outbound-capable file in the app is on a reviewed list (a new one fails the test); the set reachable from the inbound mail pipeline is pinned; screening's SQL is `INSERT` into its two tables plus reads and nothing else. A failing guard is a stop sign.
- The money guard (`gate.ts`) refuses; it never acts. Staging keeps outbound email off; nothing here changes that.

## Operating it

- Apply migration 213 before deploying the build and before enabling the flag. Without it the Incoming page shows "not screened", and with the flag on the money guard refuses with a 503 (logged as an error) until it is applied.
- Enable the `emailScreening` flag for a role in Admin → Features. The backend treats "enabled for any role" as on, for everyone.
- Set `EMAIL_SCREENING_HEADERS=true` first if reply-to and encryption checks are wanted; it applies to mail that arrives afterwards.
- List `email_screening_tone` in `AI_PURPOSES_ENABLED` (and have `AI_ENABLED=true`) to turn the tone read on. Leave it off and screening runs on plain code.
- **Tuning the known-domain list:** the list is read from contractors (`EmailAddress`), staff and tenants on record, `ORG_EMAIL_DOMAINS`, and `EMAIL_SCREENING_KNOWN_DOMAINS` (comma separated, ten-minute cache). A real sender flagged as a look-alike is either a second domain to add there, or a record to correct. `EMAIL_SCREENING_TRUSTED_LINK_DOMAINS` adds link hosts that need no comment (portals staff use daily). Do not add a domain just to quiet one email: the manager override, with a reason, exists for that, and is logged.
- A manager's approval covers the screening it was made against. Overrides are rows in `dbo.EmailScreeningOverrides` (who, role, when, the reason); read them there.
- Rules versions are stored on every row (`RulesVersion`, `PromptVersion`); change the version when a rule changes.
