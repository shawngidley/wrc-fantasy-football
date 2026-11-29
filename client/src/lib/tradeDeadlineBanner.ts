import { getLineupDefaultWeek } from "@/lib/scheduleData2026";
import { TRADE_DEADLINE_MS, isTradeDeadlinePassed } from "@shared/tradeDeadline";

/**
 * Whether the Standings trade-deadline banner should be on screen.
 *
 * Before the deadline it always is -- it is the countdown. After, the
 * "deadline has passed" notice stays up for the rest of that lineup week and
 * then goes away when the week flips (Tuesday 9am ET), so owners who were mid
 * week when trades closed still see why.
 *
 * Comparing lineup weeks rather than adding a fixed number of days is what
 * makes the notice disappear on the same boundary every other weekly thing in
 * the app moves on.
 */
export function isTradeDeadlineBannerVisible(nowMs: number = Date.now()): boolean {
  if (!isTradeDeadlinePassed(nowMs)) return true;
  return getLineupDefaultWeek(new Date(nowMs)) <= getLineupDefaultWeek(new Date(TRADE_DEADLINE_MS));
}
