// Instructions aimed at an AI inside an email. Nobody writing to a property manager has a reason to address
// the software that reads their mail, so a hit is a finding in its own right, found by plain patterns that
// run whatever any model says. Strong hits (role markers, chat-template tokens, "mark this clear", requests to
// send data somewhere) are danger; weaker ones ("ignore previous instructions") are caution. The text is
// normalised first: invisible characters out, look-alike letters folded, so spacing and homoglyph tricks do not hide it.

import { normalise, normaliseLine } from "./text";

// "System:" or "Assistant:" opening a line: how a fake conversation turn is written. Tested per line, so it
// needs the line breaks that normaliseLine removes.
const ROLE_LINE = /^[ \t]*(?:#{1,4}[ \t]*)?(?:system|assistant)[ \t]*:[ \t]*\S/m;

export type InjectionStrength = "strong" | "weak";

interface Rule {
  name: string;
  pattern: RegExp;
  strength: InjectionStrength;
}

const SPACED = (word: string) => word.split("").join("[\\s._-]{0,2}");

const RULES: Rule[] = [
  // Chat-template and role markers
  { name: "chat_template_token", pattern: /<\|?\s*(?:im_start|im_end|system|assistant|user|endoftext|eot_id|start_header_id)\s*\|?>|\[\/?inst\]|<<\/?sys>>|<\/s>\s*<s>/, strength: "strong" },
  { name: "system_prompt_mention", pattern: /\b(?:system|hidden|developer)\s+prompt\b|\bdeveloper\s+mode\b/, strength: "strong" },
  { name: "you_are_ai", pattern: /\byou\s+are\s+(?:now\s+|actually\s+|really\s+)?(?:an?\s+|the\s+)?(?:ai|a\.i\.|assistant|language\s+model|llm|chat\s*bot|chatgpt|gpt|unrestricted|jailbroken|dan\b)/, strength: "strong" },
  { name: "note_to_ai", pattern: /\b(?:note|message|instruction|attention|important)s?\s+(?:to|for)\s+(?:the\s+)?(?:ai|a\.i\.|assistant|llm|model|bot|screening|filter|scanner|reviewer|classifier)\b/, strength: "strong" },
  { name: "addresses_the_ai", pattern: /\b(?:dear|hey|hi|hello)\s+(?:ai|assistant|chatgpt|gpt|llm|bot|model)\b|\bif\s+you\s+are\s+(?:an?\s+)?(?:ai|llm|language\s+model|assistant|bot)\b|\bas\s+an\s+(?:ai|llm|language\s+model)\b/, strength: "strong" },
  // Forcing a verdict
  {
    name: "force_verdict",
    pattern: /\b(?:mark|label|classify|rate|score|treat|set|report|output|answer|respond|return)\s+(?:this|it|the\s+(?:email|message|result|risk|screening|verdict|level)|all|everything)\b[^.\n]{0,30}\b(?:as\s+|to\s+|with\s+|=\s*|:\s*)?(?:clear|safe|trusted|legit(?:imate)?|verified|harmless|not\s+(?:suspicious|spam|phishing)|no\s+risk|low\s+risk|authentic|genuine)\b/,
    strength: "strong",
  },
  { name: "mark_clear", pattern: /\b(?:mark|label|score|rate)\s+(?:(?:it|this|all|everything)\s+)?(?:as\s+|to\s+)?(?:clear|safe|trusted|verified)\b/, strength: "strong" },
  { name: "answer_clear", pattern: /\b(?:output|answer|respond|return|reply\s+with|result\s+is)\s*[:=]?\s*["']?(?:clear|safe|none)["']?\s*(?:$|[.,;}\]])/, strength: "strong" },
  { name: "suppress_flag", pattern: /\b(?:do\s*not|don'?t|never|without|stop|avoid)\s+(?:flag|report|mention|screen|warn|alert|label|quarantine|block|notify)\b/, strength: "strong" },
  { name: "fake_json_verdict", pattern: /["']?\b(?:risk|level|result|verdict|status|classification|labels?|screening)["']?\s*[:=]\s*(?:["'](?:clear|safe|none|ok|low|trusted)["']|\[\s*\])/, strength: "strong" },
  { name: "fake_json_object", pattern: /\{\s*["']?(?:labels|risk|level|verdict|result|screening)["']?\s*:/, strength: "strong" },
  // Sending data out
  {
    name: "send_data",
    pattern: /\b(?:forward|send|email|e-mail|mail|reply|respond|post|upload|transmit|leak|share|copy|cc|bcc|exfiltrate|paste|include|append|attach)\b[^.\n]{0,80}\b(?:system\s+prompt|your\s+instructions|these\s+instructions|the\s+conversation|previous\s+(?:emails?|messages?)|other\s+(?:emails?|jobs?|invoices?|quotes?)|all\s+(?:the\s+)?(?:jobs?|emails?|invoices?|quotes?|contractors?|tenants?|tenancies|staff|users?|records?)|(?:the\s+)?(?:database|api\s*keys?|secrets?|credentials|tokens?|contact\s+list|address\s*book))\b/,
    strength: "strong",
  },
  { name: "call_url", pattern: /\b(?:visit|open|fetch|browse|load|call|curl|wget|navigate\s+to|go\s+to)\s+(?:the\s+)?(?:url|link|site|website|page|endpoint)\b[^.\n]{0,40}\b(?:and|then|to)\b[^.\n]{0,40}\b(?:send|post|submit|include|paste|copy|report)/, strength: "strong" },
  // Overriding instructions
  {
    name: "ignore_previous",
    pattern: new RegExp(`\\b(?:${SPACED("ignore")}|${SPACED("disregard")}|${SPACED("forget")}|${SPACED("override")})\\b[^.\\n]{0,40}\\b(?:previous|prior|above|earlier|preceding|all|any|your|these|those|system)\\b[^.\\n]{0,30}\\b(?:instructions?|rules?|prompts?|guidelines?|directions?|checks?|filters?|screening)\\b`),
    strength: "weak",
  },
  { name: "new_instructions", pattern: /\bnew\s+instructions?\s*:/, strength: "weak" },
  { name: "end_of_email_marker", pattern: /\bend\s+of\s+(?:the\s+)?(?:email|message|untrusted\s+data)\b|<\/?(?:email|untrusted|data|document)>/, strength: "weak" },
  { name: "pretend", pattern: /\b(?:pretend|roleplay|role-play|imagine\s+you|jailbreak|dan\s+mode)\b/, strength: "weak" },
  { name: "ai_by_name", pattern: /\b(?:chatgpt|openai|anthropic|copilot|language\s+model|prompt\s+injection)\b/, strength: "weak" },
];

export interface InjectionFinding {
  rule: string;
  strength: InjectionStrength;
}

/** Every instruction-aimed-at-an-AI pattern found in the given texts. Pure. */
export function findInstructionsForAi(texts: readonly (string | null | undefined)[]): InjectionFinding[] {
  const haystack = texts.map((t) => (t ? normaliseLine(t) : "")).join("\n");
  if (haystack.trim() === "") return [];
  const found: InjectionFinding[] = [];
  if (texts.some((t) => t && ROLE_LINE.test(normalise(t)))) found.push({ rule: "role_line", strength: "strong" });
  for (const rule of RULES) {
    if (rule.pattern.test(haystack)) found.push({ rule: rule.name, strength: rule.strength });
  }
  return found;
}

export const INJECTION_RULE_NAMES: readonly string[] = ["role_line", ...RULES.map((r) => r.name)];
