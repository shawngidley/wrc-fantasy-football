import { describe, expect, it } from "vitest";
import { AUTO_RIVALRY_WEEK, planAutoRivalryGames, rivalryPayoutForMatchup, RIVALRY_GAME_PRIZE } from "./autoRivalry";
import { SCHEDULE_2026 } from "../client/src/lib/scheduleData2026";
import { REGULAR_SEASON_WEEKS } from "../client/src/lib/playoffPicture";

const ids = new Map([["A", "team-a"], ["B", "team-b"], ["C", "team-c"], ["D", "team-d"]]);
const week14 = [["A", "B"], ["C", "D"]] as const;

describe("planAutoRivalryGames", () => {
  it("is week 14, the last regular season week", () => {
    expect(AUTO_RIVALRY_WEEK).toBe(14);
    // Not a coincidence worth losing: assigning these to a playoff week would
    // put them in a week the regular-season payout loop never scores.
    expect(AUTO_RIVALRY_WEEK).toBe(REGULAR_SEASON_WEEKS);
  });

  it("the schedule really has a regular-season week 14 to read matchups from", () => {
    const schedule = SCHEDULE_2026.find(e => e.week === AUTO_RIVALRY_WEEK && e.type === "regular");
    expect(schedule).toBeDefined();
    expect(schedule!.matchups.length).toBe(6);
  });

  it("gives every owner without a rivalry game their week 14 matchup", () => {
    expect(planAutoRivalryGames(week14, ids, new Set())).toEqual([
      { team_id: "team-a", opponent_team_id: "team-b" },
      { team_id: "team-b", opponent_team_id: "team-a" },
      { team_id: "team-c", opponent_team_id: "team-d" },
      { team_id: "team-d", opponent_team_id: "team-c" },
    ]);
  });

  it("leaves an owner who already chose one alone, but still assigns their opponent", () => {
    expect(planAutoRivalryGames(week14, ids, new Set(["team-a", "team-c", "team-d"]))).toEqual([
      { team_id: "team-b", opponent_team_id: "team-a" },
    ]);
  });

  it("adds nothing once everyone has one", () => {
    expect(planAutoRivalryGames(week14, ids, new Set(ids.values()))).toEqual([]);
  });

  it("skips a matchup whose owner cannot be mapped to a team", () => {
    expect(planAutoRivalryGames([["A", "Z"]], ids, new Set())).toEqual([]);
  });

  it("never gives one team two rows, which the season unique constraint forbids", () => {
    const rows = planAutoRivalryGames(week14, ids, new Set());
    expect(new Set(rows.map(r => r.team_id)).size).toBe(rows.length);
  });

  // Against the real week 14 schedule, with the four owners who had not picked
  // one as of 2026-12-04. Only David R. vs Jason is a matchup where BOTH lack
  // one, so it is the only game that pays double; Keith and Scott M. are paired
  // with owners who already have theirs, so those pay single.
  it("produces the right rows and the one doubled game for the real week 14", () => {
    const owners = ["Jonas", "Keith", "David R.", "Jason", "Jamie", "Dan", "Bill", "Scott N.", "Shawn", "Scott M.", "David S.", "Greg"];
    const byOwner = new Map(owners.map(o => [o, `team-${o.toLowerCase().replace(/[^a-z]/g, "")}`]));
    const withoutRivalry = ["Keith", "David R.", "Jason", "Scott M."];
    const haveRivalry = new Set(owners.filter(o => !withoutRivalry.includes(o)).map(o => byOwner.get(o)!));
    const matchups = SCHEDULE_2026.find(e => e.week === AUTO_RIVALRY_WEEK && e.type === "regular")!.matchups;

    const rows = planAutoRivalryGames(matchups, byOwner, haveRivalry);
    expect(rows).toEqual([
      { team_id: "team-keith", opponent_team_id: "team-jonas" },
      { team_id: "team-davidr", opponent_team_id: "team-jason" },
      { team_id: "team-jason", opponent_team_id: "team-davidr" },
      { team_id: "team-scottm", opponent_team_id: "team-shawn" },
    ]);

    // Group the rows into matchups the way the finalizer's own query does, and
    // price each one.
    const payoutFor = (a: string, b: string) =>
      rivalryPayoutForMatchup(rows.filter(r => (r.team_id === a && r.opponent_team_id === b) || (r.team_id === b && r.opponent_team_id === a)).map(r => r.team_id));
    expect(payoutFor("team-davidr", "team-jason")).toBe(60);
    expect(payoutFor("team-keith", "team-jonas")).toBe(30);
    expect(payoutFor("team-scottm", "team-shawn")).toBe(30);
    expect(payoutFor("team-jamie", "team-dan")).toBe(0);
  });
});

describe("rivalryPayoutForMatchup", () => {
  it("pays $30 when only one owner has the game as a rivalry game", () => {
    expect(rivalryPayoutForMatchup(["team-a"])).toBe(30);
    expect(rivalryPayoutForMatchup(["team-a"])).toBe(RIVALRY_GAME_PRIZE);
  });

  it("pays double when both owners have it", () => {
    expect(rivalryPayoutForMatchup(["team-a", "team-b"])).toBe(60);
  });

  it("never pays a team twice for a duplicate row", () => {
    expect(rivalryPayoutForMatchup(["team-a", "team-a"])).toBe(30);
  });

  it("pays nothing with no rivalry rows", () => {
    expect(rivalryPayoutForMatchup([])).toBe(0);
  });

  // The single-declaration case is what every already-finalized 2026 week paid,
  // so the new code must not move any of them. Scott N.'s week 13 game vs Jason
  // is the one still unresolved, and it is a single declaration.
  it("still pays exactly $30 for a one-sided declaration, as every paid week did", () => {
    expect(rivalryPayoutForMatchup(["team-scottn"])).toBe(30);
  });
});
