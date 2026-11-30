import { errorMessage } from "./errorMessage";

// Two helpers for `npm run migrate` when it runs unattended in the deploy.
//
// A serverless database that has paused itself refuses the first sign-in while
// it resumes (SQL error 40613, usually under a minute). The staging deploy of
// 30 Nov 2026 met this at 01:09 UTC and stopped before applying anything;
// waiting for the database is the fix, not a re-run by hand.

const DATABASE_RESUMING = /is not currently available|\b40613\b/i;

export interface ResumeOptions {
  attempts?: number;
  log?: (msg: string) => void;
  wait?: (ms: number) => Promise<void>;
  waitMs?: number;
}

/** Wraps a connection factory so a database that is resuming is waited for.
 *  Any other failure, and the last attempt's, is thrown unchanged. */
export function withDatabaseResume<T>(connect: () => Promise<T>, options: ResumeOptions = {}): () => Promise<T> {
  const { attempts = 9, log = () => {}, waitMs = 20_000 } = options;
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  return async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await connect();
      } catch (err) {
        if (attempt >= attempts || !DATABASE_RESUMING.test(errorMessage(err))) throw err;
        log(`migrate: the database is resuming (attempt ${attempt} of ${attempts}); trying again in ${waitMs / 1000} s`);
        await wait(waitMs);
      }
    }
  };
}

/** The failure as a GitHub Actions annotation. The step log needs a GitHub
 *  sign-in; an annotation shows the reason on the run page. Server names are
 *  left out because the run page is public. */
export function failureAnnotation(message: string): string {
  const safe = message
    .replace(/[\w-]+\.database\.windows\.net/gi, "<server>")
    // The run page of a public repository shows this line to anyone: no server or database name, no address.
    .replace(/\bserver '[^']*'/gi, "server '<server>'")
    .replace(/\bdatabase '[^']*'/gi, "database '<database>'")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<address>")
    .slice(0, 800);
  const escaped = safe.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  return `::error title=Migrations did not apply::${escaped}`;
}
