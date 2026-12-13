/**
 * Free-agent market state, driven by the weekly FAAB cycle:
 *   - Sun 9am ET -> Sun 1pm ET: open waiver window right after the Sunday
 *     award -- first-come-first-served instant adds, no FAAB cost
 *   - Every other hour: FAAB bidding (blind bids, resolved automatically
 *     Thu 9am and Sun 9am)
 *
 * Bidding is now open continuously except during that Sunday open-waiver
 * window -- including Sun 1pm through Tue 9am, which used to be a hard
 * "closed" window while the week's games played out. Bids placed from 1pm
 * Sunday on are for NEXT week (getFaabBiddingWeek bumps the week), and the
 * per-player kickoff lock is checked against that upcoming week -- whose
 * games haven't started -- so every free agent is biddable and the award
 * lands the following Thursday 9am. There is no longer a "closed" state;
 * the enum value is kept for compatibility with existing callers.
 *
 * The automated award itself (server/scheduledFaabAward.ts) runs at both
 * Thu and Sun 9am. Only the Sunday 9am -> open_waiver -> 1pm bidding
 * sequence is a visible state transition here; Thursday's award happens in
 * the middle of an otherwise continuous bidding window.
 */

export type FreeAgentMarketState = "bidding" | "open_waiver" | "closed" | "season_closed";

/**
 * End of season. The last FAAB run is Thursday, December 17, 2026 at 9am ET,
 * the Thursday of week 15. From then the waiver wire is free pickups only
 * (the same first come, first served adds as the Sunday window) until the first
 * week 15 game kicks off, and then it is closed for the rest of the season.
 *
 * Verified against ESPN: week 15's first game is SF @ LAC, Thursday December 17
 * at 8:15pm ET (2026-12-18T01:15Z), so the free window is about eleven hours.
 */
export const FINAL_FAAB_RUN_AT = new Date("2026-12-17T09:00:00-05:00");
export const FINAL_WAIVER_WEEK = 15;
/**
 * Backstop: whatever the schedule says, the final free pickup window is over by
 * Friday morning. The window is meant to end at the Thursday night kickoff, so
 * a schedule lookup that returns nothing (and so reports "not kicked off") can
 * never leave the waiver wire open past this point.
 */
export const FINAL_WINDOW_HARD_END = new Date("2026-12-18T07:00:00-05:00");

/**
 * The market state once the end of the season is taken into account. Before the
 * last FAAB run nothing changes. From then on there is no bidding and no Sunday
 * window: the state is the final free pickup window until week 15 kicks off, and
 * season_closed after. `finalWeekKickedOff` is undefined when the kickoff could
 * not be checked, which counts as closed rather than risk an add after kickoff.
 */
export function applySeasonEnd(
  base: FreeAgentMarketState,
  now: Date,
  finalWeekKickedOff: boolean | undefined,
): FreeAgentMarketState {
  if (now.getTime() < FINAL_FAAB_RUN_AT.getTime()) return base;
  if (now.getTime() >= FINAL_WINDOW_HARD_END.getTime()) return "season_closed";
  return finalWeekKickedOff === false ? "open_waiver" : "season_closed";
}

export function getFreeAgentMarketState(now = new Date()): FreeAgentMarketState {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "numeric",
    hour12: false,
  }).formatToParts(now);
  const weekday = parts.find(p => p.type === "weekday")?.value;
  const hour = Number(parts.find(p => p.type === "hour")?.value ?? -1);

  if (weekday === "Sun" && hour >= 9 && hour < 13) return "open_waiver";
  // Everything else is bidding. From 1pm Sunday through Tue 9am the bids are
  // for next week (see getFaabBiddingWeek); the rest of the week they're for
  // the current week. Either way the market is open.
  return "bidding";
}
