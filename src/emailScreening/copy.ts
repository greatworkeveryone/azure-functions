// What each finding says to office staff, in plain words, and what to do about it. The detail (a host name, a
// file type) is built by code from parsed facts and goes behind "Details". These strings are the only wording
// a screen or an error message uses; the stored result holds codes, not sentences.

import type { FindingCode, RiskLevel } from "./types";

export interface FindingCopy {
  advice: string;
  title: string;
}

const PHONE = "Check by phone using a number you already have, not one from this email.";

export const FINDING_COPY: Record<FindingCode, FindingCopy> = {
  attachment_archive: { advice: "Only open it if you were expecting it from this sender.", title: "It has a zipped or packed file attached." },
  attachment_double_extension: { advice: "Do not open it. It is made to look like a document.", title: "An attached file is pretending to be a different kind of file." },
  attachment_hidden_characters: { advice: "Do not open it.", title: "An attached file name has hidden characters in it." },
  attachment_macro: { advice: "Only open it if you were expecting it, and never turn on macros.", title: "It has an Office file attached that can run programs." },
  attachment_risky: { advice: "Do not open it.", title: "It has a file attached that can run a program on your computer." },
  attachment_web_page: { advice: "Do not open it. Ask for a PDF instead.", title: "It has a web page attached, which is a common way to steal sign-ins." },
  auth_dmarc_fail: { advice: PHONE, title: "The sender's mail system says this was not really sent by them." },
  auth_not_recorded: { advice: PHONE, title: "There is no record that the sender was checked." },
  auth_not_verified: { advice: PHONE, title: "We could not confirm who sent this." },
  auth_spf_fail: { advice: "Treat it with care.", title: "It came from a mail server the sender does not use." },
  auth_unsigned: { advice: PHONE, title: "This message carries no proof of who sent it." },
  bank_details_change: { advice: `Do not change any bank details because of an email. ${PHONE}`, title: "It says bank details have changed." },
  bank_details_present: { advice: "Make sure the details match what you already have on file before paying.", title: "It contains bank account details." },
  code_present: { advice: "If you did not just ask for a code, someone may be trying to sign in to an account. Tell the person who looks after IT.", title: "It contains a sign-in code." },
  code_request: { advice: "Never read out or send a code, or approve a sign-in you did not start. Call the person on a number you already have.", title: "It asks for a sign-in code, or for you to approve a sign-in." },
  credential_request: { advice: "Do not enter your password from an email. Go to the site yourself.", title: "It asks for a password or tries to get you to sign in." },
  display_name_address: { advice: PHONE, title: "The sender's name shows a different email address from the real one." },
  display_name_impersonation: { advice: PHONE, title: "The sender is using the name of someone we know, from a different address." },
  link_hidden_characters: { advice: "Do not click it.", title: "A link has hidden characters in it." },
  link_lookalike: { advice: "Do not click it.", title: "A link goes to a site made to look like one we know." },
  link_odd_scheme: { advice: "Do not click it.", title: "A link is built to run code rather than open a web page." },
  link_punycode: { advice: "Do not click it unless you know the site.", title: "A link goes to a site whose name uses unusual letters." },
  link_raw_ip: { advice: "Do not click it.", title: "A link goes to a number address instead of a website name." },
  link_shortener: { advice: "Do not click it. Ask for the full address.", title: "A link is shortened, so you cannot see where it goes." },
  link_text_mismatch: { advice: "Do not click it.", title: "A link shows one website but goes to another." },
  link_unfamiliar: { advice: "Check you know the site before you click.", title: "A link goes to a site we have no record of." },
  link_userinfo: { advice: "Do not click it.", title: "A link starts with a name that makes it look like a different site." },
  reader_flagged: { advice: "Read it carefully before acting on it.", title: "The mail reader marked this as suspicious." },
  reply_to_differs: { advice: "Reply to the address you already have.", title: "Replies would go to a different address from the sender's." },
  reply_to_risky: { advice: `Do not reply to this. ${PHONE}`, title: "Replies would go to a different, doubtful address." },
  screening_limit_reached: { advice: "Read the whole email yourself before acting on it, and check by phone if it asks for money or a sign-in.", title: "This email is too long or has too many links for us to check all of it." },
  sender_homoglyph: { advice: PHONE, title: "The sender's address is made to look like one we know." },
  sender_hidden_characters: { advice: PHONE, title: "The sender's name or address has hidden characters in it." },
  sender_idn: { advice: "Check you know this sender.", title: "The sender's address uses unusual letters." },
  sender_ip_literal: { advice: "Check it another way before you act on it.", title: "The sender's address is a number, not a website name." },
  sender_lookalike: { advice: PHONE, title: "The sender's address is very close to one we know, but not the same." },
  ai_instructions: { advice: "Read it carefully. Nothing here has been acted on.", title: "It contains instructions aimed at an AI." },
  ai_instructions_strong: { advice: "Treat this as hostile. Nothing here has been acted on.", title: "It contains instructions aimed at an AI, to hide itself or to send out information." },
  transport_unencrypted: { advice: "Do not send anything private by reply.", title: "It crossed the internet without encryption on its last step." },
  tone_authority_claim: { advice: PHONE, title: "It claims to come from someone senior or official." },
  tone_payment_redirection: { advice: `Do not change where money goes because of an email. ${PHONE}`, title: "It pushes you to pay somewhere new." },
  tone_secrecy_request: { advice: "Talk to a colleague before acting.", title: "It asks you to keep this quiet." },
  tone_threat_or_penalty: { advice: "Do not be rushed. Check before acting.", title: "It threatens a penalty, or shutdown, if you do not act." },
  tone_urgency_pressure: { advice: "Take your time and check first.", title: "It pushes you to act right now." },
};

export const LEVEL_HEADLINE: Record<RiskLevel, string> = {
  caution: "Check this one before you act on it",
  clear: "No warning signs found",
  danger: "This email looks unsafe. Check it another way before you act on it",
};
