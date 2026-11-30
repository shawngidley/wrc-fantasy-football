import { describe, expect, it } from "vitest";
import { aggregateWeeklyStatRows, groupDstRowsByTeam } from "./routers";

describe("aggregateWeeklyStatRows", () => {
  it("sums basic counting stats across multiple weeks", () => {
    const rows = [
      { gp: 1, rush_att: 20, rush_yds: 100, rush_td: 1, wrc_pts: 14.0 },
      { gp: 1, rush_att: 15, rush_yds: 80, rush_td: 0, wrc_pts: 8.0 },
    ];
    const result = aggregateWeeklyStatRows(rows);
    expect(result.gp).toBe(2);
    expect(result.rushAtt).toBe(35);
    expect(result.rushYds).toBe(180);
    expect(result.rushTD).toBe(1);
    expect(result.wrcPts).toBe(22.0);
  });

  it("averages passRating only across weeks with pass attempts, not every week", () => {
    // A RB with a single trick-play pass attempt in one week shouldn't
    // have their (very different) rushing-heavy weeks drag down or
    // otherwise distort a passRating average that should only reflect
    // actual passing weeks.
    const rows = [
      { gp: 1, pass_att: 30, pass_rating: 95.0 },
      { gp: 1, pass_att: 0, pass_rating: 0 }, // no passing this week -- shouldn't count toward the average
      { gp: 1, pass_att: 25, pass_rating: 105.0 },
    ];
    const result = aggregateWeeklyStatRows(rows);
    expect(result.passRating).toBe(100.0); // average of 95 and 105, not all three
  });

  it("computes ptsPerGame from games actually played (gp), not the number of weekly rows", () => {
    // A bye week or a week the player didn't play still gets a row
    // (gp=0) -- it shouldn't count toward the games-played denominator.
    const rows = [
      { gp: 1, wrc_pts: 20.0 },
      { gp: 0, wrc_pts: 0 }, // bye week / did not play
      { gp: 1, wrc_pts: 10.0 },
    ];
    const result = aggregateWeeklyStatRows(rows);
    expect(result.gp).toBe(2);
    expect(result.wrcPts).toBe(30.0);
    expect(result.ptsPerGame).toBe(15.0); // 30 / 2, not 30 / 3
  });

  it("returns all zeros for an empty rows array", () => {
    const result = aggregateWeeklyStatRows([]);
    expect(result.gp).toBe(0);
    expect(result.wrcPts).toBe(0);
    expect(result.ptsPerGame).toBe(0);
    expect(result.passRating).toBe(0);
  });

  it("sums DST-specific fields correctly", () => {
    const rows = [
      { gp: 1, sacks: 3, def_int: 1, fumbles_recovered: 1, def_td: 0, wrc_pts: 15.0 },
      { gp: 1, sacks: 2, def_int: 0, fumbles_recovered: 0, def_td: 1, wrc_pts: 10.0 },
    ];
    const result = aggregateWeeklyStatRows(rows);
    expect(result.sacks).toBe(5);
    expect(result.defInt).toBe(1);
    expect(result.fumblesRecovered).toBe(1);
    expect(result.defTD).toBe(1);
    expect(result.wrcPts).toBe(25.0);
  });

  it("handles missing/null field values as 0 rather than throwing or producing NaN", () => {
    const rows = [{ gp: 1 }];
    const result = aggregateWeeklyStatRows(rows);
    expect(result.rushYds).toBe(0);
    expect(result.wrcPts).toBe(0);
    expect(Number.isNaN(result.ptsPerGame)).toBe(false);
  });
});

describe("groupDstRowsByTeam", () => {
  // The reason this is keyed by team at all: the same defense is stored under
  // the draft-pool name some weeks and the roster name others, so keying by
  // name returns only the weeks that happened to carry the name you asked for.
  it("sums a team's weeks even when they are stored under different names", () => {
    // Two DIFFERENT weeks, one under each spelling -- that is the case this
    // function exists for. The weeks are explicit because rows are now deduped
    // per week, so "same team, same week, two names" means something else
    // entirely (see the duplicate test below).
    const rows = [
      { nfl_team: "KC", week: 1, player_name: "KC Chiefs", gp: 1, sacks: 3, def_int: 1, wrc_pts: 9.0 },
      { nfl_team: "KC", week: 2, player_name: "Kansas City Chiefs", gp: 1, sacks: 2, def_int: 0, wrc_pts: 4.0 },
    ];
    const result = groupDstRowsByTeam(rows);
    expect(Object.keys(result)).toEqual(["KC"]);
    expect(result.KC.gp).toBe(2);
    expect(result.KC.sacks).toBe(5);
    expect(result.KC.defInt).toBe(1);
    expect(result.KC.wrcPts).toBe(13.0);
  });

  it("keeps separate teams separate", () => {
    const rows = [
      { nfl_team: "KC", gp: 1, sacks: 3 },
      { nfl_team: "BUF", gp: 1, sacks: 1 },
    ];
    const result = groupDstRowsByTeam(rows);
    expect(result.KC.sacks).toBe(3);
    expect(result.BUF.sacks).toBe(1);
  });

  // Rows can carry either code depending on which feed wrote them, and the page
  // looks up by the app's own normalized code.
  it("normalizes the team code so Tank01's and the app's spellings merge", () => {
    const rows = [
      { nfl_team: "JAX", week: 1, gp: 1, sacks: 2 },
      { nfl_team: "JAC", week: 2, gp: 1, sacks: 3 },
    ];
    const result = groupDstRowsByTeam(rows);
    expect(Object.keys(result)).toEqual(["JAC"]);
    expect(result.JAC.sacks).toBe(5);
  });

  it("skips a row with no team rather than inventing an empty bucket", () => {
    const result = groupDstRowsByTeam([{ nfl_team: "", gp: 1 }, { nfl_team: "KC", gp: 1 }]);
    expect(Object.keys(result)).toEqual(["KC"]);
  });

  it("returns an empty map for no rows", () => {
    expect(groupDstRowsByTeam([])).toEqual({});
  });

  // The real defect this guards. Weeks 1-3 of 2026 each held two rows for the
  // same defense under two spellings, because the finalizer's upsert conflicts
  // on player_name and the name changed when the defense changed hands. Summing
  // every row counted those weeks twice: GB's season read 144 points over 13
  // games on the Free Agents page instead of 124 over 10.
  it("counts a week stored twice under two names only once", () => {
    const rows = [
      { nfl_team: "GB", week: 1, player_name: "GB Packers", created_at: "2026-09-15T20:33:06Z", gp: 1, sacks: 0, def_int: 1, pts_against: 0, wrc_pts: 9.0 },
      { nfl_team: "GB", week: 1, player_name: "Green Bay Packers", created_at: "2026-10-01T15:53:21Z", gp: 1, sacks: 3, def_int: 1, pts_against: 39, wrc_pts: 9.0 },
      { nfl_team: "GB", week: 4, player_name: "Green Bay Packers", created_at: "2026-10-01T15:53:21Z", gp: 1, sacks: 2, def_int: 0, pts_against: 20, wrc_pts: 6.0 },
    ];
    const result = groupDstRowsByTeam(rows);
    expect(result.GB.gp).toBe(2);
    expect(result.GB.wrcPts).toBe(15.0);
    expect(result.GB.defInt).toBe(1);
  });

  // Which of the two to keep is not arbitrary: the older copies of those eight
  // real rows had sacks and points-against left at zero, so the later
  // finalization is the complete one.
  it("keeps the newest row when a week has two, whichever order they arrive in", () => {
    const older = { nfl_team: "NE", week: 2, player_name: "New England Patriots", created_at: "2026-09-22T03:15:30Z", gp: 1, sacks: 0, pts_against: 0, wrc_pts: 20.0 };
    const newer = { nfl_team: "NE", week: 2, player_name: "NE Patriots", created_at: "2026-10-01T15:53:26Z", gp: 1, sacks: 4, pts_against: 3, wrc_pts: 20.0 };
    for (const rows of [[older, newer], [newer, older]]) {
      const result = groupDstRowsByTeam(rows);
      expect(result.NE.gp).toBe(1);
      expect(result.NE.wrcPts).toBe(20.0);
      expect(result.NE.sacks).toBe(4);
      expect(result.NE.ptsAgainst).toBe(3);
    }
  });

  it("does not treat two weeks as duplicates just because one row lacks created_at", () => {
    const rows = [
      { nfl_team: "TB", week: 1, player_name: "TB Buccaneers", gp: 1, sacks: 2, wrc_pts: 5.0 },
      { nfl_team: "TB", week: 2, player_name: "Tampa Bay Buccaneers", created_at: "2026-10-01T15:53:26Z", gp: 1, sacks: 1, wrc_pts: 4.0 },
    ];
    const result = groupDstRowsByTeam(rows);
    expect(result.TB.gp).toBe(2);
    expect(result.TB.wrcPts).toBe(9.0);
  });
});
