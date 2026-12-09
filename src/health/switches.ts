// The settings that change behaviour without any screen saying so, read for deep
// health. Words and flags only: never a key, a secret, an address or a URL.

import { digestMode } from "../digest/config";
import { isStaging } from "../config/stagingGuard";
import { sweepMode, sweepSince } from "../escalation/config";
import { twoPersonGrantEnabled } from "../roleGrants";

export interface HealthSwitches {
  digest: "dry-run" | "live" | "off";
  environment: string;
  /** True when the staging guard is on: AZURE_FUNCTIONS_ENVIRONMENT is "Staging", or a deployed app that is not exactly "Production". Email, MYOB, Teams, myBuildings, Planner and website writes are refused. */
  stagingGuardActive: boolean;
  /** Nightly myBuildings read: on unless set to "false". */
  mybuildingsSync: boolean;
  /** Pushing contractor details to myBuildings: on unless set to "false" (and never on staging). */
  mybuildingsContractorPush: boolean;
  /** Closing the linked myBuildings work request when a job reaches Done: opt-in ("true"), never on staging. */
  mybuildingsCloseOnDone: boolean;
  privilegedGrantTwoPerson: boolean;
  escalationSweep: { mode: "dry-run" | "live" | "off"; since: string | null };
}

export function healthSwitches(env: NodeJS.ProcessEnv = process.env): HealthSwitches {
  const since = sweepSince(env);
  return {
    digest: digestMode(env),
    environment: env.AZURE_FUNCTIONS_ENVIRONMENT ?? "unknown",
    escalationSweep: { mode: sweepMode(env), since: since ? (env.ESCALATION_SWEEP_SINCE ?? "").trim() : null },
    mybuildingsCloseOnDone: !isStaging(env) && env.MYBUILDINGS_CLOSE_ON_DONE === "true",
    mybuildingsContractorPush: !isStaging(env) && String(env.MYBUILDINGS_CONTRACTOR_PUSH ?? "").trim().toLowerCase() !== "false",
    mybuildingsSync: env.MYBUILDINGS_SYNC_ENABLED === "true",
    privilegedGrantTwoPerson: twoPersonGrantEnabled(env),
    stagingGuardActive: isStaging(env),
  };
}
