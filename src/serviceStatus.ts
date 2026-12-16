// What is switched on, as booleans, for the screens that must say "not switched on yet" instead of a button that
// does nothing (getServiceStatus). Every value is derived from the same setting or table the enforcing code reads,
// by the same rule, so this can never say "on" while the gate is off. It carries no secret, setting name, host,
// address or company-file id: booleans, a timestamp, and the AI purpose keys.

import type { Connection } from "tedious";
import { isConfigured, listPurposeIds, readAiConfig } from "./ai";
import { commsMode } from "./comms/config";
import { isStaging } from "./config/stagingGuard";
import { executeQuery } from "./db";
import { readMyobAuthRow } from "./myob-auth-store";
import { relinkReason } from "./myob-auth-status";
import { readFileMode } from "./myob-company-files-store";
import { readControls } from "./myob-controls-store";
import { plannerSyncEnabled } from "./plannerFlag";

export interface ServiceStatus {
  /** The AI purposes that would answer right now: none unless the gateway is on and configured. */
  aiPurposesEnabled: string[];
  /** Mass email (broadcast, notices) is live: not off, not a dry run, not staging. */
  emailBroadcastEnabled: boolean;
  /** Floorplan's own emails (replies, purchase orders) can leave: false on staging, which never reaches real mail. */
  emailSendingEnabled: boolean;
  /** The nightly myBuildings read is switched on (MYBUILDINGS_SYNC_ENABLED is exactly "true"). */
  myBuildingsSyncEnabled: boolean;
  /** The newest time any building's work requests were read from myBuildings; null when never, or unreadable. */
  myBuildingsLastSyncedAt: string | null;
  /** A MYOB link exists and is usable, and this is not staging. */
  myobConnected: boolean;
  /** The CFO has paused the company file: everything to MYOB is refused, reads included. */
  myobPaused: boolean;
  /** A write could leave today: master switch on, file in write mode, not paused, a write control live. */
  myobWritesEnabled: boolean;
  /** Planner tasks are created (PLANNER_SYNC_ENABLED is exactly "true") and this is not staging. */
  plannerEnabled: boolean;
}

export interface MyobStatus {
  myobConnected: boolean;
  myobPaused: boolean;
  myobWritesEnabled: boolean;
}

const MYOB_OFF: MyobStatus = { myobConnected: false, myobPaused: false, myobWritesEnabled: false };

/** The MYOB booleans, by the rules myobRequest applies (myob-request-guard.ts, myob-controls.ts). Unreadable means off. */
export async function readMyobStatus(connection: Connection, env: NodeJS.ProcessEnv = process.env): Promise<MyobStatus> {
  if (isStaging(env)) return MYOB_OFF;
  try {
    const auth = await readMyobAuthRow(connection);
    const connected = auth !== null && relinkReason(auth) === null;
    const configured = env.MYOB_COMPANY_FILE_ID?.trim().toLowerCase() || "";
    const file = configured || (auth?.BusinessId ? String(auth.BusinessId).toLowerCase() : "");
    if (!file) return { ...MYOB_OFF, myobConnected: connected };
    const controls = await readControls(connection, file);
    const paused = controls.some((row) => row.pausedAll);
    const mode = await readFileMode(connection, file);
    const writes =
      env.MYOB_WRITES_ENABLED === "true" &&
      mode === "write" &&
      !paused &&
      controls.some((row) => row.operation !== "purchases.read" && row.enabled && !row.dryRun);
    return { myobConnected: connected, myobPaused: paused, myobWritesEnabled: writes };
  } catch {
    return MYOB_OFF;
  }
}

async function myBuildingsLastSyncedAt(connection: Connection): Promise<string | null> {
  try {
    const rows = await executeQuery(connection, "SELECT MAX(WRsLastSyncedAt) AS LastSynced FROM dbo.Buildings WHERE WRsLastSyncedAt IS NOT NULL");
    const value = rows[0]?.LastSynced;
    return value instanceof Date ? value.toISOString() : null;
  } catch {
    return null;
  }
}

function aiPurposes(): string[] {
  const config = readAiConfig();
  if (!config.enabled || !isConfigured(config)) return [];
  return listPurposeIds().filter((id) => config.enabledPurposes.includes(id));
}

export async function readServiceStatus(connection: Connection, env: NodeJS.ProcessEnv = process.env): Promise<ServiceStatus> {
  const staging = isStaging(env);
  return {
    ...(await readMyobStatus(connection, env)),
    aiPurposesEnabled: aiPurposes(),
    emailBroadcastEnabled: !staging && commsMode(env) === "live",
    emailSendingEnabled: !staging,
    myBuildingsLastSyncedAt: await myBuildingsLastSyncedAt(connection),
    myBuildingsSyncEnabled: env.MYBUILDINGS_SYNC_ENABLED === "true",
    plannerEnabled: !staging && plannerSyncEnabled(env),
  };
}
