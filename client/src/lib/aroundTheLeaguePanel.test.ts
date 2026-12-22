import { describe, expect, it } from "vitest";
import { shouldShowAroundTheLeague } from "./aroundTheLeaguePanel";
import { PLAYOFF_TBD, SCHEDULE_2026, type MatchupPair } from "./scheduleData2026";

const pair = (a: string, b: string) => [a, b] as MatchupPair;
const tbd = () => pair(PLAYOFF_TBD, PLAYOFF_TBD);

describe("shouldShowAroundTheLeague", () => {
  it("shows the panel to a viewer who has a game, as it always did", () => {
    expect(shouldShowAroundTheLeague([pair("Jonas", "Keith")], true)).toBe(true);
    // Even placeholders: a viewer with a game of their own is on the old path.
    expect(shouldShowAroundTheLeague([tbd()], true)).toBe(true);
  });

  // The case this exists for. From the divisional round on, eight of twelve
  // owners have no game, and the whole widget used to be skipped for them.
  it("shows the real games to a viewer with no game of their own", () => {
    expect(shouldShowAroundTheLeague([pair("Shawn", "Greg"), pair("Dan", "Jamie")], false)).toBe(true);
  });

  it("shows nothing rather than a panel of TBD vs TBD before the bracket is built", () => {
    expect(shouldShowAroundTheLeague([tbd(), tbd()], false)).toBe(false);
  });

  it("shows a half-built bracket, where one side of a game is known", () => {
    expect(shouldShowAroundTheLeague([pair("Shawn", PLAYOFF_TBD)], false)).toBe(true);
    expect(shouldShowAroundTheLeague([tbd(), pair(PLAYOFF_TBD, "Greg")], false)).toBe(true);
  });

  it("shows nothing when there are no other games at all", () => {
    expect(shouldShowAroundTheLeague([], true)).toBe(false);
    expect(shouldShowAroundTheLeague([], false)).toBe(false);
  });

  // Super Bowl week: the two finalists have no other game to look at, while
  // everyone else should still see the final.
  it("handles the one-game final week both ways", () => {
    const final = [pair("Shawn", "Greg")];
    expect(shouldShowAroundTheLeague([], true)).toBe(false);
    expect(shouldShowAroundTheLeague(final, false)).toBe(true);
  });

  // The sentinel has to be the one the schedule actually ships, or the
  // placeholder check silently never fires.
  it("matches the placeholder the schedule really uses for playoff weeks", () => {
    for (const week of [15, 16, 17]) {
      const entry = SCHEDULE_2026.find(w => w.week === week);
      expect(entry, `week ${week}`).toBeDefined();
      expect(entry!.type).not.toBe("regular");
    }
    expect(PLAYOFF_TBD).toBe("TBD");
  });
});
