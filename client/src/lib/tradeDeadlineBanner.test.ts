import { describe, expect, it } from "vitest";
import { isTradeDeadlineBannerVisible } from "./tradeDeadlineBanner";
import { TRADE_DEADLINE_MS } from "@shared/tradeDeadline";
import { getLineupDefaultWeek } from "@/lib/scheduleData2026";

const at = (iso: string) => new Date(iso).getTime();

describe("isTradeDeadlineBannerVisible", () => {
  it("shows the countdown before the deadline", () => {
    expect(isTradeDeadlineBannerVisible(TRADE_DEADLINE_MS - 60_000)).toBe(true);
    expect(isTradeDeadlineBannerVisible(at("2026-11-01T12:00:00Z"))).toBe(true);
  });

  // Both failure modes here are silent: hiding at once means nobody ever sees
  // that trades closed, and never hiding leaves a dead banner up all season.
  it("keeps the passed notice up for the rest of the deadline's lineup week", () => {
    expect(isTradeDeadlineBannerVisible(TRADE_DEADLINE_MS + 60_000)).toBe(true);
    expect(isTradeDeadlineBannerVisible(at("2026-11-29T18:00:00Z"))).toBe(true); // Sunday after
    expect(isTradeDeadlineBannerVisible(at("2026-12-01T13:59:00Z"))).toBe(true); // Tue 8:59am ET
  });

  it("hides once the lineup week flips at Tuesday 9am ET, and stays hidden", () => {
    expect(isTradeDeadlineBannerVisible(at("2026-12-01T14:00:00Z"))).toBe(false); // Tue 9:00am ET
    expect(isTradeDeadlineBannerVisible(at("2026-12-08T14:00:00Z"))).toBe(false);
    expect(isTradeDeadlineBannerVisible(at("2027-01-15T14:00:00Z"))).toBe(false);
  });

  // The deadline must not fall in the final lineup week, or the week can never
  // advance past it and the notice would never clear.
  it("sits in a week the schedule can advance beyond", () => {
    const deadlineWeek = getLineupDefaultWeek(new Date(TRADE_DEADLINE_MS));
    expect(getLineupDefaultWeek(new Date(at("2027-01-15T14:00:00Z")))).toBeGreaterThan(deadlineWeek);
  });
});
