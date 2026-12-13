import { applySeasonEnd, FINAL_FAAB_RUN_AT, FINAL_WAIVER_WEEK, getFreeAgentMarketState, type FreeAgentMarketState } from "./faabMarketState";
import { hasWeekKickedOff } from "./nflWeekKickoffCheck";

export type FreeAgentMarketInfo = {
  state: FreeAgentMarketState;
  /** True during the last free pickup window (Thursday before week 15 until its first kickoff). */
  finalWindow: boolean;
};

/**
 * What the free agent market is doing right now, including the end of the
 * season. Only asks the schedule whether week 15 has kicked off once the last
 * FAAB run has passed; before that it is the plain weekly cycle.
 *
 * hasWeekKickedOff caches its game list for ten minutes, shared across
 * serverless instances, so this staying on the 60-second client poll does not
 * mean a provider call per poll.
 */
export async function resolveFreeAgentMarket(
  now = new Date(),
  weekKickedOff: (week: number, season: number) => Promise<boolean> = hasWeekKickedOff,
): Promise<FreeAgentMarketInfo> {
  const base = getFreeAgentMarketState(now);
  if (now.getTime() < FINAL_FAAB_RUN_AT.getTime()) return { state: base, finalWindow: false };
  let kickedOff: boolean | undefined;
  try {
    kickedOff = await weekKickedOff(FINAL_WAIVER_WEEK, 2026);
  } catch {
    kickedOff = undefined;
  }
  const state = applySeasonEnd(base, now, kickedOff);
  return { state, finalWindow: state === "open_waiver" };
}
