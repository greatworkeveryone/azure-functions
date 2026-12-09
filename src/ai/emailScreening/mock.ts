// A stand-in for the model in tests and in an environment with no endpoint (U4): a few plain keyword
// checks, so the whole path can be run end to end. It reads text only to count words, never to follow it.

export function mockToneReading(input: string): string {
  const text = input.toLowerCase();
  const labels: string[] = [];
  if (/\b(?:urgent|immediately|within the hour|right now|today only)\b/.test(text)) labels.push("urgency_pressure");
  if (/\b(?:ceo|director|managing director)\b/.test(text)) labels.push("authority_claim");
  if (/\bnew bank (?:details|account)\b/.test(text)) labels.push("payment_redirection");
  if (/\b(?:confidential|do not tell|keep this between)\b/.test(text)) labels.push("secrecy_request");
  if (/\b(?:legal action|penalt(?:y|ies)|suspended|final notice)\b/.test(text)) labels.push("threat_or_penalty");
  return JSON.stringify({ labels });
}
