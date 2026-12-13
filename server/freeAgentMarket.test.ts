import { describe, expect, it, vi } from "vitest";
import { applySeasonEnd, FINAL_FAAB_RUN_AT, FINAL_WAIVER_WEEK, FINAL_WINDOW_HARD_END } from "./faabMarketState";
import { resolveFreeAgentMarket } from "./freeAgentMarket";
import { shouldProcessFaabAwardNow } from "./scheduledFaabAward";

// December 2026 is EST (UTC-5). Thu Dec 17 9am ET = 14:00Z. Week 15's Thursday
// night game is SF @ LAC at 8:15pm ET = Fri 01:15Z, confirmed against ESPN.
const at = (iso: string) => new Date(iso);
const neverKicked = async () => false;
const kicked = async () => true;

describe("end of season waiver wire", () => {
  it("is Thursday December 17 at 9am ET, the Thursday of week 15", () => {
    expect(FINAL_FAAB_RUN_AT.toISOString()).toBe("2026-12-17T14:00:00.000Z");
    expect(FINAL_WAIVER_WEEK).toBe(15);
    // The hard end has to sit AFTER the real Thursday night kickoff, or it
    // would cut the free window short rather than back it up.
    expect(FINAL_WINDOW_HARD_END.getTime()).toBeGreaterThan(at("2026-12-18T01:15:00Z").getTime());
  });

  it("changes nothing before the last FAAB run, and does not even check the schedule", async () => {
    const check = vi.fn(neverKicked);
    // Sunday Dec 13, 10:30am ET: the normal Sunday open window.
    expect(await resolveFreeAgentMarket(at("2026-12-13T15:30:00Z"), check)).toEqual({ state: "open_waiver", finalWindow: false });
    // Wed Dec 16: ordinary bidding.
    expect(await resolveFreeAgentMarket(at("2026-12-16T18:00:00Z"), check)).toEqual({ state: "bidding", finalWindow: false });
    // Thu Dec 17, 8:59am ET, one minute before the last run.
    expect(await resolveFreeAgentMarket(at("2026-12-17T13:59:00Z"), check)).toEqual({ state: "bidding", finalWindow: false });
    expect(check).not.toHaveBeenCalled();
  });

  it("opens free pickups at the last FAAB run and keeps them until week 15 kicks off", async () => {
    expect(await resolveFreeAgentMarket(at("2026-12-17T14:00:00Z"), neverKicked)).toEqual({ state: "open_waiver", finalWindow: true });
    expect(await resolveFreeAgentMarket(at("2026-12-18T01:14:00Z"), neverKicked)).toEqual({ state: "open_waiver", finalWindow: true });
  });

  it("closes for the season once week 15 has kicked off", async () => {
    expect(await resolveFreeAgentMarket(at("2026-12-18T01:16:00Z"), kicked)).toEqual({ state: "season_closed", finalWindow: false });
  });

  it("stays closed for good: the Sunday window never reopens it, nor does bidding", async () => {
    // Sunday Dec 20, 10am ET: would be open_waiver in a normal week.
    expect(await resolveFreeAgentMarket(at("2026-12-20T15:00:00Z"), kicked)).toEqual({ state: "season_closed", finalWindow: false });
    // Tuesday Dec 22 and a playoff Thursday.
    expect(await resolveFreeAgentMarket(at("2026-12-22T16:00:00Z"), kicked)).toEqual({ state: "season_closed", finalWindow: false });
    expect(await resolveFreeAgentMarket(at("2026-12-31T20:00:00Z"), kicked)).toEqual({ state: "season_closed", finalWindow: false });
  });

  it("fails safe to closed when the kickoff cannot be checked", async () => {
    const broken = async () => { throw new Error("Tank01 down"); };
    expect(await resolveFreeAgentMarket(at("2026-12-17T20:00:00Z"), broken)).toEqual({ state: "season_closed", finalWindow: false });
  });

  it("has a hard stop Friday 7am ET even if the schedule wrongly says week 15 has not kicked off", async () => {
    expect(await resolveFreeAgentMarket(at("2026-12-18T11:59:00Z"), neverKicked)).toEqual({ state: "open_waiver", finalWindow: true });
    expect(await resolveFreeAgentMarket(at("2026-12-18T12:00:00Z"), neverKicked)).toEqual({ state: "season_closed", finalWindow: false });
    expect(await resolveFreeAgentMarket(at("2026-12-20T15:00:00Z"), neverKicked)).toEqual({ state: "season_closed", finalWindow: false });
  });

  it("applySeasonEnd leaves the base state alone before the last run", () => {
    expect(applySeasonEnd("bidding", at("2026-12-14T15:00:00Z"), undefined)).toBe("bidding");
    expect(applySeasonEnd("open_waiver", at("2026-12-13T15:00:00Z"), undefined)).toBe("open_waiver");
  });
});

/**
 * The automated award needs an END bound as well as a start one. A bid whose
 * drop player is still inside the 48-hour waiver hold is HELD at award time --
 * filtered out and left pending so it carries to the next run. Without this
 * bound, a bid held at the final Thursday run would be awarded at the Sunday
 * December 20 run, putting a player on a roster after the wire closed for the
 * season.
 */
describe("the automated FAAB award stops after the final run", () => {
  it("still runs the final Thursday December 17 award", () => {
    expect(shouldProcessFaabAwardNow(at("2026-12-17T14:00:00Z"))).toBe(true);
    expect(shouldProcessFaabAwardNow(at("2026-12-17T14:30:00Z"))).toBe(true);
  });

  it("does not run at any award window after it", () => {
    // Sunday Dec 20 9am ET -- the run that would have awarded a held bid.
    expect(shouldProcessFaabAwardNow(at("2026-12-20T14:00:00Z"))).toBe(false);
    // Thu Dec 24 and Sun Dec 27, both 9am ET.
    expect(shouldProcessFaabAwardNow(at("2026-12-24T14:00:00Z"))).toBe(false);
    expect(shouldProcessFaabAwardNow(at("2026-12-27T14:00:00Z"))).toBe(false);
  });

  it("still runs the ordinary awards earlier in the season", () => {
    expect(shouldProcessFaabAwardNow(at("2026-12-13T14:00:00Z"))).toBe(true); // Sun Dec 13 9am ET
    expect(shouldProcessFaabAwardNow(at("2026-11-26T14:00:00Z"))).toBe(true); // Thu Nov 26 9am ET
    expect(shouldProcessFaabAwardNow(at("2026-12-16T18:00:00Z"))).toBe(false); // Wed, not a window
  });
});
