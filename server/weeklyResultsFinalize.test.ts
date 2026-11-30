import { describe, expect, it } from "vitest";
import { moneyOwedIdForOwner, resolveTeamStatsKey, sacksFrom, defensePoints, attributeOffenseFramedDefenseStats, playerPoints, isGameFinal, pointsAllowedFor, weeklyRecordDelta, buildWeeklyStatRowInputs, buildWeeklyStatRow, canonicalDstName, findDuplicateDstTeams, type WeeklyStatRowInput } from "./weeklyResultsFinalize";
import type { RosterPlayerRow } from "../shared/rosterPlayerResolution";
import type { PlayerSeasonStats } from "../shared/playerSeasonStats";

describe("moneyOwedIdForOwner", () => {
  it("matches every owner's actual money_owed.id (verified against Money.tsx's DEFAULT_OWNERS)", () => {
    expect(moneyOwedIdForOwner("Shawn")).toBe("shawn");
    expect(moneyOwedIdForOwner("Greg")).toBe("greg");
    expect(moneyOwedIdForOwner("Jonas")).toBe("jonas");
    expect(moneyOwedIdForOwner("Jamie")).toBe("jamie");
    expect(moneyOwedIdForOwner("Bill")).toBe("bill");
    expect(moneyOwedIdForOwner("Scott M.")).toBe("scottm");
    expect(moneyOwedIdForOwner("David S.")).toBe("davids");
    expect(moneyOwedIdForOwner("David R.")).toBe("davidr");
    expect(moneyOwedIdForOwner("Scott N.")).toBe("scottn");
    expect(moneyOwedIdForOwner("Jason")).toBe("jason");
    expect(moneyOwedIdForOwner("Keith")).toBe("keith");
    expect(moneyOwedIdForOwner("Dan")).toBe("dan");
  });
});

describe("resolveTeamStatsKey", () => {
  it("resolves 'home' to the game's actual home team abbreviation", () => {
    expect(resolveTeamStatsKey("home", { home: "SEA", away: "NE" })).toBe("SEA");
  });

  it("resolves 'away' to the game's actual away team abbreviation", () => {
    expect(resolveTeamStatsKey("away", { home: "SEA", away: "NE" })).toBe("NE");
  });

  it("normalizes known team code aliases (e.g. ARI stays ARI, JAX becomes JAC)", () => {
    expect(resolveTeamStatsKey("home", { home: "jax", away: "ari" })).toBe("JAC");
    expect(resolveTeamStatsKey("away", { home: "jax", away: "ari" })).toBe("ARI");
  });

  it("returns undefined for a key that is neither 'home' nor 'away'", () => {
    expect(resolveTeamStatsKey("SEA", { home: "SEA", away: "NE" })).toBeUndefined();
  });

  it("returns undefined if the game is missing the relevant home/away field", () => {
    expect(resolveTeamStatsKey("home", { away: "NE" })).toBeUndefined();
    expect(resolveTeamStatsKey("away", { home: "SEA" })).toBeUndefined();
  });
});

describe("sacksFrom", () => {
  it("parses sacks from the combined sacksAndYardsLost field (e.g. '3-10' -> 3)", () => {
    expect(sacksFrom({ sacksAndYardsLost: "3-10" })).toBe(3);
  });

  it("prefers a plain sacks field over sacksAndYardsLost if both are present", () => {
    expect(sacksFrom({ sacks: 5, sacksAndYardsLost: "3-10" })).toBe(5);
  });

  it("returns 0 when neither field is present", () => {
    expect(sacksFrom({})).toBe(0);
  });
});

describe("defensePoints (confirmed rules: sack 2pts, fumble/interception 3pts each, touchdown 6pts, safety 2pts -- nothing else)", () => {
  it("scores sacks from sacksAndYardsLost correctly (this was the actual bug: always 0 before)", () => {
    expect(defensePoints({ sacksAndYardsLost: "3-10" })).toBe(6); // 3 sacks * 2
  });

  it("scores each confirmed category correctly", () => {
    expect(defensePoints({ defensiveInterceptions: 2 })).toBe(6); // 2 * 3
    expect(defensePoints({ fumblesRecovered: 1 })).toBe(3);
    expect(defensePoints({ defTD: 1 })).toBe(6);
    expect(defensePoints({ safeties: 1 })).toBe(2);
  });

  it("does not score points-allowed or a blocked-kick bonus -- confirmed neither is a real category", () => {
    expect(defensePoints({})).toBe(0);
  });
});

describe("attributeOffenseFramedDefenseStats", () => {
  // Real, confirmed data from the actual box score (NE @ SEA, Sept 9 2026):
  // New England's defense genuinely had 2 sacks, Seattle's had 3 -- but
  // Tank01's own teamStats entries show the OPPOSITE numbers under each
  // team's own key, since sacksAndYardsLost tracks that team's OFFENSE
  // being sacked, not their defense's sacks.
  const teamStatsBody = {
    away: { sacksAndYardsLost: "3-10", team: "NE" }, // NE's OFFENSE was sacked 3 times (by SEA's defense)
    home: { sacksAndYardsLost: "2-12", team: "SEA" }, // SEA's OFFENSE was sacked 2 times (by NE's defense)
  };

  it("attributes the OPPONENT's sacksAndYardsLost to this team's defense (away entry)", () => {
    const result = attributeOffenseFramedDefenseStats("away", teamStatsBody.away, teamStatsBody);
    // NE's defense credit should be SEA's "2-12" (2 sacks), not NE's own "3-10"
    expect(sacksFrom(result)).toBe(2);
  });

  it("attributes the OPPONENT's sacksAndYardsLost to this team's defense (home entry)", () => {
    const result = attributeOffenseFramedDefenseStats("home", teamStatsBody.home, teamStatsBody);
    // SEA's defense credit should be NE's "3-10" (3 sacks), not SEA's own "2-12"
    expect(sacksFrom(result)).toBe(3);
  });

  it("preserves all other fields from the team's own stats, only overriding sack fields", () => {
    const result = attributeOffenseFramedDefenseStats("away", teamStatsBody.away, teamStatsBody);
    expect(result.team).toBe("NE"); // unchanged, still this team's own field
  });

  it("full pipeline: defensePoints on the attributed stats gives the correct, confirmed sack total", () => {
    const neDefenseStats = attributeOffenseFramedDefenseStats("away", { defensiveInterceptions: 0, safeties: 0 }, teamStatsBody);
    expect(defensePoints(neDefenseStats)).toBe(4); // 2 sacks * 2 = 4, matching the real box score
  });
});

describe("attributeOffenseFramedDefenseStats -- fumble recovery", () => {
  // Real, confirmed data from the actual live game (NO @ DET): Detroit's
  // DST had no fumblesRecovered field at all, only fumblesLost: "1"
  // under Detroit's own entry -- representing Detroit's own offense
  // losing a fumble. The box score confirmed New Orleans recovered one
  // of their own two fumbles and lost the other to Detroit's defense.
  const fumbleTeamStatsBody = {
    home: { fumblesLost: "1", team: "DET" },
    away: { fumblesLost: "1", team: "NO" },
  };

  it("attributes the OPPONENT's fumblesLost as this team's fumblesRecovered", () => {
    const result = attributeOffenseFramedDefenseStats("home", fumbleTeamStatsBody.home, fumbleTeamStatsBody);
    expect(result.fumblesRecovered).toBe("1");
  });

  it("full pipeline: defensePoints correctly credits Detroit's confirmed scenario (SACK 5, INT 2, FR 1 = 19)", () => {
    const detTeamStatsBody = {
      // NO's own entry: NO's offense was sacked 5 times and lost 1
      // fumble -- both of which are exactly what DET's defense should
      // be credited for.
      home: { sacksAndYardsLost: "5-32", fumblesLost: "1", team: "NO" },
      away: { team: "DET" }, // DET's own raw entry, unused for these two fields
    };
    const detAttributed = attributeOffenseFramedDefenseStats("away", detTeamStatsBody.away, detTeamStatsBody);
    const detStats = { ...detAttributed, defensiveInterceptions: 2 };
    expect(defensePoints(detStats)).toBe(19); // 5*2 + 2*3 + 1*3 = 19
  });
});

describe("playerPoints TE reception bonus", () => {
  // Confirmed live: Tank01's own position field is empty ("") for
  // player-level box score stats. finalizeWeeklyResultsFromTank was
  // calling playerPoints(entry, entry.pos) directly, so this always
  // failed the TE-reception check regardless of the player's real
  // position -- silently dropping WRC's 1.5/reception TE bonus from
  // every TE's official, recorded weekly score. Fixed by looking up
  // each player's real position from the already-fetched roster data
  // instead of trusting Tank01's empty field.
  it("applies the 1.5/reception bonus when given the correct position (T. McBride: 9 rec, 95 yds, 1 TD)", () => {
    const pts = playerPoints({ Receiving: { receptions: 9, recYds: 95, recTD: 1 } }, "TE");
    expect(pts).toBe(29.0); // 9*1.5 + 95*0.1 + 1*6
  });

  it("applies the 1.5/reception bonus (D. Goedert: 4 rec, 77 yds, 2 TD)", () => {
    const pts = playerPoints({ Receiving: { receptions: 4, recYds: 77, recTD: 2 } }, "TE");
    expect(pts).toBe(25.7); // 4*1.5 + 77*0.1 + 2*6
  });

  it("does NOT apply the TE bonus when given Tank01's own empty position string -- demonstrates the exact bug being fixed", () => {
    const pts = playerPoints({ Receiving: { receptions: 9, recYds: 95, recTD: 1 } }, "");
    expect(pts).toBe(24.5); // 9*1.0 + 9.5 + 6.0 -- the old, buggy result
  });

  it("does not apply any reception bonus for a non-TE position", () => {
    const pts = playerPoints({ Receiving: { receptions: 8, recYds: 68 } }, "WR");
    expect(pts).toBe(14.8); // 8*1.0 + 6.8
  });
});

describe("pointsAllowedFor", () => {
  // A defense allowed what the OTHER team scored, so the side has to be
  // crossed. Getting this backwards reads plausibly on any blowout and only
  // shows up as a defense credited with its own offense's output.
  const body = { homePts: "24", awayPts: "10" };

  it("takes the opponent's score, not its own team's", () => {
    expect(pointsAllowedFor("home", body)).toBe(10);
    expect(pointsAllowedFor("away", body)).toBe(24);
  });

  it("handles a numeric wire type and a real shutout", () => {
    expect(pointsAllowedFor("home", { homePts: 31, awayPts: 0 })).toBe(0);
    expect(pointsAllowedFor("away", { homePts: 0, awayPts: 17 })).toBe(0);
  });

  // undefined leaves the stat line's existing value alone rather than
  // overwriting it with a wrong 0.
  it("is undefined when the box score carries no score", () => {
    expect(pointsAllowedFor("home", {})).toBeUndefined();
    expect(pointsAllowedFor("home", { awayPts: "" })).toBeUndefined();
    expect(pointsAllowedFor("home", { awayPts: null })).toBeUndefined();
    expect(pointsAllowedFor("home", { awayPts: "n/a" })).toBeUndefined();
    expect(pointsAllowedFor("home", undefined)).toBeUndefined();
  });
});

describe("defensePoints with points allowed attached", () => {
  // WRC's D/ST rules have no points-allowed tier, so carrying the stat must
  // not shift a defense's score.
  it("scores a defense identically with and without ptsAgainst", () => {
    const stats = { sacksAndYardsLost: "3-18", defensiveInterceptions: 1, fumblesRecovered: 1, safeties: 0 };
    expect(defensePoints({ ...stats, ptsAgainst: 31 })).toBe(defensePoints(stats));
  });
});

describe("isGameFinal", () => {
  // Confirmed directly with Tank01 support: gameStatusCode "2" means
  // final/completed. "0"=not started, "1"=in progress, "3"=postponed,
  // "4"=suspended -- none of those count as final.
  it("returns true when gameStatusCode is 2 (final/completed)", () => {
    expect(isGameFinal({ gameStatusCode: "2" })).toBe(true);
    expect(isGameFinal({ gameStatusCode: 2 })).toBe(true); // also handles a numeric wire type
  });

  it("returns false for every other gameStatusCode value", () => {
    expect(isGameFinal({ gameStatusCode: "0" })).toBe(false); // not started
    expect(isGameFinal({ gameStatusCode: "1" })).toBe(false); // in progress
    expect(isGameFinal({ gameStatusCode: "3" })).toBe(false); // postponed
    expect(isGameFinal({ gameStatusCode: "4" })).toBe(false); // suspended
  });

  it("ignores gameStatus text when gameStatusCode is present -- confirmed live: getNFLGamesForWeek's stale gameStatus text ('Scheduled') was the exact bug this replaces trusting", () => {
    // gameStatusCode wins even if gameStatus text looks stale/wrong.
    expect(isGameFinal({ gameStatusCode: "2", gameStatus: "Scheduled" })).toBe(true);
  });

  it("falls back to gameStatus text when gameStatusCode is missing", () => {
    expect(isGameFinal({ gameStatus: "Final" })).toBe(true);
    expect(isGameFinal({ gameStatus: "Final/OT" })).toBe(true);
    expect(isGameFinal({ gameStatus: "Completed" })).toBe(true);
    expect(isGameFinal({ gameStatus: "Scheduled" })).toBe(false);
    expect(isGameFinal({ gameStatus: "Live - In Progress" })).toBe(false);
  });

  it("returns false for null/undefined/empty input", () => {
    expect(isGameFinal(null)).toBe(false);
    expect(isGameFinal(undefined)).toBe(false);
    expect(isGameFinal({})).toBe(false);
  });
});

describe("weeklyRecordDelta", () => {
  // Confirmed with the commissioner: head-to-head win/loss is worth 2
  // wins/losses, beating/missing the median is worth 1 more -- so a
  // team's weekly record moves by 0-3 wins and 0-3 losses total.
  it("wins both (head-to-head and median): 3 wins, 0 losses", () => {
    expect(weeklyRecordDelta("W", true)).toEqual({ winsDelta: 3, lossesDelta: 0 });
  });

  it("wins head-to-head only (below median): 2 wins, 1 loss", () => {
    expect(weeklyRecordDelta("W", false)).toEqual({ winsDelta: 2, lossesDelta: 1 });
  });

  it("wins median only (loses head-to-head): 1 win, 2 losses", () => {
    expect(weeklyRecordDelta("L", true)).toEqual({ winsDelta: 1, lossesDelta: 2 });
  });

  it("loses both: 0 wins, 3 losses", () => {
    expect(weeklyRecordDelta("L", false)).toEqual({ winsDelta: 0, lossesDelta: 3 });
  });

  it("a head-to-head tie contributes 0 wins/losses from that component -- only the median component applies", () => {
    expect(weeklyRecordDelta("T", true)).toEqual({ winsDelta: 1, lossesDelta: 0 });
    expect(weeklyRecordDelta("T", false)).toEqual({ winsDelta: 0, lossesDelta: 1 });
  });
});

describe("buildWeeklyStatRowInputs", () => {
  const stat = (wrcPts: number): PlayerSeasonStats => ({
    gp: 1, passCmp: 0, passAtt: 0, passYds: 0, passTD: 0, passInt: 0, passRating: 0,
    rushAtt: 0, rushYds: 0, rushTD: 0, receptions: 0, targets: 0, recYds: 0, recTD: 0,
    fgMade: 0, fgAtt: 0, fgYds: 0, fgMade1To39: 0, fgMade40To49: 0, fgMade50To59: 0, fgMade60Plus: 0,
    xpMade: 0, xpAtt: 0, sacks: 0, defInt: 0, fumblesRecovered: 0, takeaways: 0, defTD: 0, dstTD: 0,
    returnTD: 0, safeties: 0, blockKicks: 0, ptsAgainst: 0, fumblesLost: 0, wrcPts, ptsPerGame: wrcPts,
  });

  it("includes a rostered player who played, with their real stat line", () => {
    const roster: RosterPlayerRow[] = [{ name: "Josh Allen", position: "QB", nfl_team: "BUF", team_id: "team-1" }];
    const result = buildWeeklyStatRowInputs(roster, { "joshallen": stat(25) }, {});
    expect(result.get("joshallen")).toEqual({ name: "Josh Allen", position: "QB", nflTeam: "BUF", statLine: stat(25) });
  });

  it("still includes a rostered player who did not play this week, with an undefined stat line", () => {
    const roster: RosterPlayerRow[] = [{ name: "Josh Allen", position: "QB", nfl_team: "BUF", team_id: "team-1" }];
    const result = buildWeeklyStatRowInputs(roster, {}, {});
    expect(result.get("joshallen")).toEqual({ name: "Josh Allen", position: "QB", nflTeam: "BUF", statLine: undefined });
  });

  it("skips a players-table row with no team_id (not actually rostered)", () => {
    const roster: RosterPlayerRow[] = [{ name: "Bench Guy", position: "RB", nfl_team: "BUF", team_id: "" }];
    const result = buildWeeklyStatRowInputs(roster, {}, {});
    expect(result.size).toBe(0);
  });

  it("includes a free agent who played, using the draft universe for position/team", () => {
    // Patrick Mahomes is in the draft universe but not rostered here.
    const result = buildWeeklyStatRowInputs([], { "patrickmahomes": stat(30) }, {});
    const row = result.get("patrickmahomes");
    expect(row?.name).toBe("Patrick Mahomes");
    expect(row?.position).toBe("QB");
    expect(row?.nflTeam).toBe("KC");
    expect(row?.statLine).toEqual(stat(30));
  });

  it("does not duplicate a player who is both rostered and appears in individualStatLines", () => {
    const roster: RosterPlayerRow[] = [{ name: "Josh Allen", position: "QB", nfl_team: "BUF", team_id: "team-1" }];
    const result = buildWeeklyStatRowInputs(roster, { "joshallen": stat(25) }, {});
    expect(result.size).toBe(1);
  });

  it("includes an unrostered DST that played, using the draft universe for the team name", () => {
    const result = buildWeeklyStatRowInputs([], {}, { KC: stat(12) });
    const row = result.get("kcchiefs");
    expect(row?.position).toBe("DST");
    expect(row?.nflTeam).toBe("KC");
    expect(row?.statLine).toEqual(stat(12));
  });

  it("skips a free agent name the draft universe does not recognize, rather than guessing", () => {
    const result = buildWeeklyStatRowInputs([], { "someunknownplayer": stat(5) }, {});
    expect(result.has("someunknownplayer")).toBe(false);
    expect(result.size).toBe(0);
  });

  // A rostered D/ST used to be persisted under the ROSTER spelling, while the
  // same defense as a free agent was persisted under the draft universe's. Both
  // are now the universe's, so the name does not move when the defense changes
  // hands.
  it("stores a rostered DST under the canonical universe name, not the roster spelling", () => {
    const roster: RosterPlayerRow[] = [{ name: "Green Bay Packers", position: "DST", nfl_team: "GB", team_id: "team-jonas" }];
    const result = buildWeeklyStatRowInputs(roster, {}, { GB: stat(9) });
    expect(result.size).toBe(1);
    expect(result.get("gbpackers")?.name).toBe("GB Packers");
    expect(result.get("gbpackers")?.statLine).toEqual(stat(9));
  });

  it("resolves the canonical name through a roster team code the universe spells differently", () => {
    // The players table stores Kansas City as KAN; the universe uses KC.
    const roster: RosterPlayerRow[] = [{ name: "Kansas City Chiefs", position: "DST", nfl_team: "KAN", team_id: "team-1" }];
    const result = buildWeeklyStatRowInputs(roster, {}, { KC: stat(12) });
    expect(result.get("kcchiefs")?.name).toBe("KC Chiefs");
    expect(result.get("kcchiefs")?.statLine).toEqual(stat(12));
  });

  it("falls back to the roster name for a DST whose team the universe does not know", () => {
    const roster: RosterPlayerRow[] = [{ name: "Oakland Invaders", position: "DST", nfl_team: "OAK", team_id: "team-1" }];
    const result = buildWeeklyStatRowInputs(roster, {}, {});
    expect(result.get("oaklandinvaders")?.name).toBe("Oakland Invaders");
  });
});

/**
 * The duplicate-row defect end to end. The finalizer upserts on
 * (week, season, player_name), so finalizing one week twice is only safe if
 * both runs produce the SAME name for a given defense. Before canonicalDstName
 * they did not: run one wrote the roster spelling and run two -- after the
 * defense was dropped -- wrote the universe spelling, leaving two rows for one
 * week. That happened for real to GB, NE, SF and TB in weeks 1-3 of 2026.
 */
describe("finalizing the same week twice after a DST changes hands", () => {
  const stat = (wrcPts: number): PlayerSeasonStats => ({
    gp: 1, passCmp: 0, passAtt: 0, passYds: 0, passTD: 0, passInt: 0, passRating: 0,
    rushAtt: 0, rushYds: 0, rushTD: 0, receptions: 0, targets: 0, recYds: 0, recTD: 0,
    fgMade: 0, fgAtt: 0, fgYds: 0, fgMade1To39: 0, fgMade40To49: 0, fgMade50To59: 0, fgMade60Plus: 0,
    xpMade: 0, xpAtt: 0, sacks: 3, defInt: 1, fumblesRecovered: 0, takeaways: 1, defTD: 0, dstTD: 0,
    returnTD: 0, safeties: 0, blockKicks: 0, ptsAgainst: 17, fumblesLost: 0, wrcPts, ptsPerGame: wrcPts,
  });

  /** One finalization: build the week's rows exactly as finalizeWeeklyResultsFromTank does. */
  const finalize = (roster: RosterPlayerRow[]) =>
    Array.from(buildWeeklyStatRowInputs(roster, {}, { GB: stat(9) }).values())
      .map(({ name, position, nflTeam, statLine }) => buildWeeklyStatRow(2, 2026, name, position, nflTeam, statLine));

  it("leaves exactly one row for that defense, under one name", () => {
    // Run one: Jonas has the Packers, whose players-table row reads
    // "Green Bay Packers". Run two: dropped, so only the stat line remains.
    const firstRun = finalize([{ name: "Green Bay Packers", position: "DST", nfl_team: "GB", team_id: "team-jonas" }]);
    const secondRun = finalize([]);

    // Apply both runs through the real upsert key, (week, season, player_name).
    const table = new Map<string, Record<string, unknown>>();
    for (const row of [...firstRun, ...secondRun]) {
      table.set(`${row.week}|${row.season}|${row.player_name}`, row);
    }

    const gbRows = Array.from(table.values()).filter(row => row.position === "DST" && row.nfl_team === "GB");
    expect(gbRows).toHaveLength(1);
    expect(gbRows[0].player_name).toBe("GB Packers");
    expect(gbRows[0].wrc_pts).toBe(9);
    // And the invariant the finalizer now warns on holds.
    expect(findDuplicateDstTeams(Array.from(table.values()) as Array<{ nfl_team?: string; player_name?: string; position?: string }>)).toEqual([]);
  });

  it("writes the same name whichever way round the two runs happen", () => {
    const asFreeAgent = finalize([]);
    const asRostered = finalize([{ name: "Green Bay Packers", position: "DST", nfl_team: "GB", team_id: "team-jonas" }]);
    expect(asFreeAgent.map(row => row.player_name)).toEqual(asRostered.map(row => row.player_name));
  });
});

describe("canonicalDstName", () => {
  it("gives one name per team, whichever code spelling it is asked with", () => {
    expect(canonicalDstName("GB")).toBe("GB Packers");
    expect(canonicalDstName("KAN")).toBe("KC Chiefs");
    expect(canonicalDstName("KC")).toBe("KC Chiefs");
    expect(canonicalDstName("JAX")).toBe("Jacksonville Jaguars");
    expect(canonicalDstName("JAC")).toBe("Jacksonville Jaguars");
  });

  it("returns undefined for a team the universe does not know", () => {
    expect(canonicalDstName("OAK")).toBeUndefined();
    expect(canonicalDstName("")).toBeUndefined();
  });
});

describe("findDuplicateDstTeams", () => {
  it("reports a team with two DST rows, naming both spellings", () => {
    expect(findDuplicateDstTeams([
      { nfl_team: "GB", player_name: "Green Bay Packers", position: "DST" },
      { nfl_team: "GB", player_name: "GB Packers", position: "DST" },
      { nfl_team: "NE", player_name: "NE Patriots", position: "DST" },
    ])).toEqual([{ team: "GB", names: ["GB Packers", "Green Bay Packers"] }]);
  });

  it("matches two rows that spell the same team code differently", () => {
    expect(findDuplicateDstTeams([
      { nfl_team: "KAN", player_name: "Kansas City Chiefs", position: "DST" },
      { nfl_team: "KC", player_name: "KC Chiefs", position: "DST" },
    ])).toEqual([{ team: "KC", names: ["KC Chiefs", "Kansas City Chiefs"] }]);
  });

  it("ignores non-DST rows, so two players on one NFL team are not a duplicate", () => {
    expect(findDuplicateDstTeams([
      { nfl_team: "BUF", player_name: "Josh Allen", position: "QB" },
      { nfl_team: "BUF", player_name: "James Cook", position: "RB" },
    ])).toEqual([]);
  });

  it("reports nothing for a clean week", () => {
    expect(findDuplicateDstTeams([
      { nfl_team: "GB", player_name: "GB Packers", position: "DST" },
      { nfl_team: "NE", player_name: "NE Patriots", position: "DST" },
    ])).toEqual([]);
  });
});

describe("buildWeeklyStatRow", () => {
  const stat = (wrcPts: number): PlayerSeasonStats => ({
    gp: 1, passCmp: 0, passAtt: 0, passYds: 0, passTD: 0, passInt: 0, passRating: 0,
    rushAtt: 0, rushYds: 0, rushTD: 0, receptions: 0, targets: 0, recYds: 0, recTD: 0,
    fgMade: 0, fgAtt: 0, fgYds: 0, fgMade1To39: 0, fgMade40To49: 0, fgMade50To59: 0, fgMade60Plus: 0,
    xpMade: 0, xpAtt: 0, sacks: 0, defInt: 0, fumblesRecovered: 0, takeaways: 0, defTD: 0, dstTD: 0,
    returnTD: 0, safeties: 0, blockKicks: 0, ptsAgainst: 0, fumblesLost: 0, wrcPts, ptsPerGame: wrcPts,
  });

  it("sets gp to 1 when the player has a real stat line -- regression test: this field was previously computed but silently missing from the returned row", () => {
    const row = buildWeeklyStatRow(1, 2026, "Josh Allen", "QB", "BUF", stat(25));
    expect(row.gp).toBe(1);
    expect(row.wrc_pts).toBe(25);
  });

  it("sets gp to 0 when the player has no stat line (did not play), with a zeroed-out row", () => {
    const row = buildWeeklyStatRow(1, 2026, "Josh Allen", "QB", "BUF", undefined);
    expect(row.gp).toBe(0);
    expect(row.wrc_pts).toBe(0);
  });

  it("includes week, season, player_name, position, and nfl_team correctly", () => {
    const row = buildWeeklyStatRow(3, 2026, "Josh Allen", "QB", "BUF", stat(18));
    expect(row.week).toBe(3);
    expect(row.season).toBe(2026);
    expect(row.player_name).toBe("Josh Allen");
    expect(row.position).toBe("QB");
    expect(row.nfl_team).toBe("BUF");
  });
});
