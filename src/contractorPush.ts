import { isStaging } from "./config/stagingGuard";

// Staging never writes to the real myBuildings, whatever the setting says (config/stagingGuard.ts).
// Used by syncContractors (must not overwrite an edit that was never pushed). Must stay identical to the
// pushEnabled rule in functions/updateContractorDetails.ts, whose text staging-guards.test.ts pins.
export const contractorPushEnabled = () => !isStaging() && String(process.env.MYBUILDINGS_CONTRACTOR_PUSH ?? "").trim().toLowerCase() !== "false";
