import type { TimerCounts } from "./timerRuns";

/**
 * Return this from a timer body that was switched off or had nothing to look at: runTimer then writes no
 * dbo.TimerRuns row and opens no connection. A body that throws always writes a row, idle or not. Health knows which
 * timers may legitimately go quiet (src/health/timerStaleness.ts).
 */
export const IDLE: TimerCounts = Object.freeze({ idle: true }) as TimerCounts;

export const isIdle = (counts: TimerCounts | void): boolean => counts !== undefined && counts !== null && counts.idle === true;
