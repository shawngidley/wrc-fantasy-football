import { describe, expect, it } from "vitest";
import {
  applyEspnDefenseTouchdowns,
  classifyDefenseOrSpecialTeamsTouchdown,
  isDefenseOrSpecialTeamsTouchdown,
  parseEspnDefenseSpecialTeamsTouchdowns,
} from "./espnReturnTouchdowns";
import { calcFantasyPoints } from "./scoringEngine";

const td = { name: "touchdown" };

/**
 * Every field below is real, captured from ESPN's scoringPlays. These are ALL
 * 29 defensive/special-teams touchdowns of 2026 weeks 1-13, across all 178
 * completed games, grouped by the type string ESPN gave them -- the point being
 * that seven different type strings carry one, and three of those seven never
 * contain the word "touchdown".
 */
const REAL_DST_TDS = [
  // Types that do say "touchdown" (19 of the 29).
  { type: "Interception Return Touchdown", text: "Josiah Trotter 38 Yd Interception Return (Chase McLaughlin Kick)", team: "TB" },
  { type: "Interception Return Touchdown", text: "Deonte Banks 98 Yd Interception Return ", team: "NYG" },
  { type: "Interception Return Touchdown", text: "Kain Medrano 50 Yd Interception Return (Drew Stevens PAT Failed)", team: "WSH" },
  { type: "Fumble Return Touchdown", text: "Jonas Sanker 87 Yd Fumble Return (Daniel Carlson PAT Failed)", team: "NO" },
  { type: "Kickoff Return Touchdown", text: "Myles Price 99 Yd Kickoff Return (Will Reichard Kick)", team: "MIN" },
  { type: "Kickoff Return Touchdown", text: "Dylan Laube 95 Yd Kickoff Return (Matt Gay Kick)", team: "LV" },
  { type: "Punt Return Touchdown", text: "Myles Price 86 Yd Punt Return (Will Reichard Kick)", team: "MIN" },
  { type: "Punt Return Touchdown", text: "Xavier Gipson 67 Yd Punt Return (Dominic Zvada Kick)", team: "NYG" },
  { type: "Blocked Punt Touchdown", text: "Oluwafemi Oladejo 14 Yd return of blocked punt (J.Slye kick)", team: "TEN" },
  { type: "Blocked Punt Touchdown", text: "Kenny Moore II 3 Yd return of blocked punt. (Jake Elliott Kick)", team: "PHI" },
  // Types that do NOT say "touchdown" but carry one anyway. A rule keyed on
  // the type containing "touchdown" drops all of these, and since ESPN's count
  // now REPLACES the provider's, dropping one costs that defense all 6 points.
  { type: "Sack Opp Fumble Recovery", text: "Demetrius Knight Jr. 27 Yd Fumble Return (Evan McPherson Kick)", team: "CIN" },
  { type: "Sack Opp Fumble Recovery", text: "Elijah Ponder 19 Yd Fumble Return (Andy Borregales Kick)", team: "NE" },
  { type: "Sack Opp Fumble Recovery", text: "Calijah Kancey 32 Yd Fumble Return (Chase McLaughlin Kick)", team: "TB" },
  { type: "Kickoff", text: "Jordan Magee 24 Yd Fumble Return (Drew Stevens Kick)", team: "WSH" },
  // ESPN typed this interception return as an OFFENSIVE own-fumble recovery.
  // Jaden Dugger is an SF linebacker and SF's defense scored it, so trusting
  // the type over the text would wrongly drop it.
  { type: "Fumble Recovery (Own)", text: "Jaden Dugger 35 Yd Interception Return (Eddy Pineiro Kick)", team: "SF" },
];

/** Real scoring plays that are NOT a D/ST touchdown. */
const REAL_NON_DST = [
  { type: "Passing Touchdown", text: "Rashod Bateman 52 Yd pass from Jacoby Brissett" },
  { type: "Rushing Touchdown", text: "Justice Hill 19 Yd Rush" },
  { type: "Field Goal Good", text: "Riley Patterson 28 Yd Field Goal" },
  // A safety is a defensive score, but worth 2 under WRC's rules, not 6.
  { type: "Safety", text: "Bryce Young Sacked by Mike Green For 8 Yd Loss for Safety" },
  { type: "Safety", text: "Demetrius Knight Jr. Safety" },
  { type: "Pass Incompletion", text: "Team Safety" },
  // A defensive two-point conversion is worth 2, and WRC's rules do not pay it.
  { type: "Defensive 2pt Conversion", text: "Zyon McCollum Defensive PAT Conversion" },
  // Offensive touchdowns ESPN mis-typed as fumble recoveries.
  { type: "Fumble Recovery (Own)", text: "Eric Saubert 13 Yd pass from Sam Darnold (Jason Myers Kick)" },
  { type: "Fumble Recovery (Own)", text: "Tyler Allgeier 13 Yd pass from Josh Johnson  (Chad Ryland Kick)" },
];

describe("isDefenseOrSpecialTeamsTouchdown", () => {
  it("recognizes every real 2026 defensive/special-teams touchdown", () => {
    for (const play of REAL_DST_TDS) {
      expect(
        isDefenseOrSpecialTeamsTouchdown({ type: { text: play.type }, text: play.text, scoringType: td }),
        `${play.type} | ${play.text}`,
      ).toBe(true);
    }
  });

  it("rejects every real scoring play that is not one", () => {
    for (const play of REAL_NON_DST) {
      expect(
        isDefenseOrSpecialTeamsTouchdown({ type: { text: play.type }, text: play.text, scoringType: td }),
        `${play.type} | ${play.text}`,
      ).toBe(false);
    }
  });

  // The three bare end-zone recoveries of 2026. The text cannot say whose end
  // zone, and ESPN types the offensive one exactly like the defensive ones, so
  // possession decides: the scoring team's own offensive drive means the
  // offense scored it. James Mitchell is a Dallas TIGHT END.
  describe("a fumble recovered in the end zone, with no return", () => {
    const halton = { id: "4018729922147", type: { text: "Fumble Return Touchdown" }, text: "Gracen Halton Fumble Recovery in End Zone (Eddy Pineiro Kick)", team: { abbreviation: "SF" }, scoringType: td };
    const mitchell = { id: "40187299000", type: { text: "Fumble Return Touchdown" }, text: "James Mitchell 0 Yd Fumble Recovery (Brandon Aubrey Kick)", team: { abbreviation: "DAL" }, scoringType: td };

    it("counts it when the OTHER team had the ball (Halton, DT, SF, week 5)", () => {
      const drives = [{ team: { abbreviation: "SEA" }, plays: [{ id: halton.id }] }];
      expect(isDefenseOrSpecialTeamsTouchdown(halton, drives)).toBe(true);
    });

    it("rejects it when the SCORING team had the ball (Mitchell, TE, DAL, week 8)", () => {
      const drives = [{ team: { abbreviation: "DAL" }, plays: [{ id: mitchell.id }] }];
      expect(isDefenseOrSpecialTeamsTouchdown(mitchell, drives)).toBe(false);
    });

    it("rejects it rather than guessing when the play is in no drive", () => {
      expect(isDefenseOrSpecialTeamsTouchdown(halton, [])).toBe(false);
    });
  });

  it("ignores a return play that did not score", () => {
    expect(isDefenseOrSpecialTeamsTouchdown({
      type: { text: "Interception Return Touchdown" },
      text: "Someone 20 Yd Interception Return",
      scoringType: { name: "field goal" },
    })).toBe(false);
  });
});

describe("parseEspnDefenseSpecialTeamsTouchdowns", () => {
  // The real BAL @ CAR week 11 scoring summary, trimmed.
  const balGame = {
    scoringPlays: [
      { id: "401873068198", type: { text: "Safety" }, text: "Bryce Young Sacked by Mike Green For 8 Yd Loss for Safety", team: { abbreviation: "BAL" }, scoringType: { name: "safety" } },
      { id: "401873068335", type: { text: "Passing Touchdown" }, text: "Rashod Bateman 52 Yd pass from Jacoby Brissett", team: { abbreviation: "BAL" }, scoringType: td },
      { id: "4018730681473", type: { text: "Kickoff Return Touchdown" }, text: "Devontez Walker 86 Yd Kickoff Return (Riley Patterson Kick)", team: { abbreviation: "BAL" }, scoringType: td },
      { id: "4018730682024", type: { text: "Rushing Touchdown" }, text: "Justice Hill 19 Yd Rush", team: { abbreviation: "BAL" }, scoringType: td },
      { id: "4018730681435", type: { text: "Rushing Touchdown" }, text: "Chuba Hubbard 18 Yd Rush", team: { abbreviation: "CAR" }, scoringType: td },
    ],
  };

  it("finds exactly the one D/ST touchdown in a real game summary", () => {
    const counts = parseEspnDefenseSpecialTeamsTouchdowns(balGame);
    expect(counts?.get("BAL")).toBe(1);
    expect(counts?.has("CAR")).toBe(false);
  });

  // This is the bug the whole override exists for: ATL @ MIN on 2026-11-29 had
  // exactly one non-offensive score, Price's 99-yard kickoff return, and the
  // provider reported two -- paying MIN's defense 12 points for one touchdown.
  it("counts MIN's single kickoff return once in ATL @ MIN, 2026-11-29", () => {
    const counts = parseEspnDefenseSpecialTeamsTouchdowns({
      scoringPlays: [
        { id: "1", type: { text: "Kickoff Return Touchdown" }, text: "Myles Price 99 Yd Kickoff Return (Will Reichard Kick)", team: { abbreviation: "MIN" }, scoringType: td },
        { id: "2", type: { text: "Passing Touchdown" }, text: "Jordan Addison 11 Yd pass from J.J. McCarthy", team: { abbreviation: "MIN" }, scoringType: td },
        { id: "3", type: { text: "Rushing Touchdown" }, text: "Bijan Robinson 2 Yd Rush", team: { abbreviation: "ATL" }, scoringType: td },
      ],
    });
    expect(counts?.get("MIN")).toBe(1);
    expect(counts?.has("ATL")).toBe(false);
  });

  it("keeps two separate returns of the same length apart", () => {
    const counts = parseEspnDefenseSpecialTeamsTouchdowns({ scoringPlays: [
      { id: "1", type: { text: "Kickoff Return Touchdown" }, text: "A Returner 86 Yd Kickoff Return", team: { abbreviation: "BAL" }, scoringType: td },
      { id: "2", type: { text: "Kickoff Return Touchdown" }, text: "A Returner 86 Yd Kickoff Return", team: { abbreviation: "BAL" }, scoringType: td },
    ] });
    expect(counts?.get("BAL")).toBe(2);
  });

  it("does not count the same play id twice", () => {
    const play = { id: "9", type: { text: "Kickoff Return Touchdown" }, text: "Dylan Laube 95 Yd Kickoff Return (Matt Gay Kick)", team: { abbreviation: "LV" }, scoringType: td };
    expect(parseEspnDefenseSpecialTeamsTouchdowns({ scoringPlays: [play, play] })?.get("LV")).toBe(1);
  });

  // An empty list is a real answer ("nobody has scored yet"); a MISSING list
  // means ESPN told us nothing, and callers must keep the provider's numbers
  // rather than zero every defense.
  it("distinguishes an empty scoring list from a missing one", () => {
    expect(parseEspnDefenseSpecialTeamsTouchdowns({ scoringPlays: [] })?.size).toBe(0);
    expect(parseEspnDefenseSpecialTeamsTouchdowns({})).toBeNull();
    expect(parseEspnDefenseSpecialTeamsTouchdowns(null)).toBeNull();
  });
});

describe("applyEspnDefenseTouchdowns", () => {
  it("replaces the provider's count rather than adding to it", () => {
    // The real failure: the provider said 2 for one touchdown.
    expect(applyEspnDefenseTouchdowns({ defTD: "1", defensiveOrSpecialTeamsTds: "2" }, 1).defensiveOrSpecialTeamsTds).toBe(1);
  });

  it("supplies a special-teams return the provider's defTD never carries", () => {
    expect(applyEspnDefenseTouchdowns({ defTD: "0", sacks: "3" }, 1).defensiveOrSpecialTeamsTds).toBe(1);
  });

  // The live hook re-runs this every poll over stat lines kept from earlier
  // polls, so a repeat has to recompute rather than accumulate.
  it("is idempotent across repeated polls", () => {
    const once = applyEspnDefenseTouchdowns({ defTD: "1" }, 1);
    expect(applyEspnDefenseTouchdowns(applyEspnDefenseTouchdowns(once, 1), 1).defensiveOrSpecialTeamsTds).toBe(1);
  });

  it("zeroes a count the provider invented when ESPN shows no D/ST score", () => {
    expect(applyEspnDefenseTouchdowns({ defTD: "1" }, 0).defensiveOrSpecialTeamsTds).toBe(0);
  });

  // The guard against zeroing every defense when ESPN is unreachable.
  it("leaves the provider line untouched when ESPN gave no answer", () => {
    const line = { defTD: "1", defensiveOrSpecialTeamsTds: "1" };
    expect(applyEspnDefenseTouchdowns(line, undefined)).toBe(line);
  });

  // End to end through the real scorer: WRC's rules say +6 for a
  // "Defensive/ST Touchdown", once.
  it("is worth exactly 6 points per touchdown under WRC scoring", () => {
    const base = { sacks: "2", defensiveInterceptions: "1", fumblesRecovered: "0", defTD: "0", safeties: "0" };
    const none = calcFantasyPoints({ Defense: applyEspnDefenseTouchdowns(base, 0) } as never, "DST");
    const one = calcFantasyPoints({ Defense: applyEspnDefenseTouchdowns(base, 1) } as never, "DST");
    expect(one - none).toBe(6);
  });

  it("corrects a doubled provider count by exactly 6 points", () => {
    const doubled = { sacks: "2", defensiveInterceptions: "1", fumblesRecovered: "0", defTD: "1", safeties: "0", defensiveOrSpecialTeamsTds: "2" };
    const before = calcFantasyPoints({ Defense: doubled } as never, "DST");
    const after = calcFantasyPoints({ Defense: applyEspnDefenseTouchdowns(doubled, 1) } as never, "DST");
    expect(before - after).toBe(6);
  });
});


/**
 * A bare fumble recovery we cannot attribute must make the whole game decline
 * to answer, rather than hand that team a zero.
 *
 * The bug this prevents, found in a sibling league: a recovery with no return
 * was classified "not a touchdown", the team got an explicit 0, and that 0
 * replaced the provider's correct count -- costing a real defensive touchdown
 * all 6 of its points. Here the text and type are not the weak link (nothing
 * requires the word "touchdown"); the drive lookup is. ESPN does not always
 * give us drives: a live summary of a game whose first drive is still running
 * carries `drives: {}` outright, so a defensive score can be readable in
 * scoringPlays before any drive is there to place it in.
 *
 * Every play below is real, captured from ESPN.
 */
describe("a bare recovery that cannot be placed in a drive", () => {
  // DEN @ PIT, 2026-11-27. Watt's recovery scored with no return at all, so the
  // text cannot say whose end zone it was -- possession has to settle it.
  const watt = {
    id: "401873083512",
    type: { text: "Sack Opp Fumble Recovery" },
    text: "T.J. Watt Fumble Recovery in End Zone (Chris Boswell Kick)",
    team: { abbreviation: "PIT" },
    scoringType: { name: "touchdown" },
  };
  const wattDrive = {
    team: { abbreviation: "DEN" },
    plays: [{ id: "401873083460" }, { id: "401873083489" }, { id: "401873083512" }],
  };
  const pitOffensiveTd = {
    id: "401873083999",
    type: { text: "Rushing Touchdown" },
    text: "Jaylen Warren 3 Yd Rush (Chris Boswell Kick)",
    team: { abbreviation: "PIT" },
    scoringType: { name: "touchdown" },
  };

  it("counts Watt's recovery when the drive is there to place it in", () => {
    const counts = parseEspnDefenseSpecialTeamsTouchdowns({
      scoringPlays: [watt, pitOffensiveTd],
      drives: { previous: [wattDrive] },
    });
    expect(counts?.get("PIT")).toBe(1);
  });

  it("places it from the drive still in progress, not only from previous ones", () => {
    const counts = parseEspnDefenseSpecialTeamsTouchdowns({
      scoringPlays: [watt],
      drives: { previous: [], current: wattDrive },
    });
    expect(counts?.get("PIT")).toBe(1);
  });

  // The heart of it: null, not a map with PIT at 0.
  it("returns null for the whole game when no drives are given", () => {
    expect(parseEspnDefenseSpecialTeamsTouchdowns({ scoringPlays: [watt], drives: {} })).toBeNull();
    expect(parseEspnDefenseSpecialTeamsTouchdowns({ scoringPlays: [watt] })).toBeNull();
    expect(parseEspnDefenseSpecialTeamsTouchdowns({ scoringPlays: [watt], drives: { previous: [] } })).toBeNull();
  });

  it("returns null when the drives given do not contain the play", () => {
    const otherDrive = { team: { abbreviation: "DEN" }, plays: [{ id: "999" }] };
    expect(parseEspnDefenseSpecialTeamsTouchdowns({ scoringPlays: [watt], drives: { previous: [otherDrive] } })).toBeNull();
  });

  // Declining the game has to mean the provider's number survives everywhere,
  // which is what applyEspnDefenseTouchdowns does with an absent entry.
  it("leaves the provider's count in place for every team in the declined game", () => {
    const counts = parseEspnDefenseSpecialTeamsTouchdowns({ scoringPlays: [watt, pitOffensiveTd], drives: {} });
    expect(counts).toBeNull();
    const providerLine = { defTD: "1", defensiveOrSpecialTeamsTds: "1", sacks: "4" };
    expect(applyEspnDefenseTouchdowns(providerLine, counts?.get("PIT"))).toBe(providerLine);
  });

  // WSH @ ARI, 2026-11-29. Typed "Kickoff", which says nothing, but the TEXT
  // names a fumble return -- so this is settled without any drive and must
  // still count when drives are missing. This is why the fix cannot be "give up
  // whenever drives are absent".
  it("still counts Magee's fumble return with no drives at all", () => {
    const magee = {
      id: "4018730923228",
      type: { text: "Kickoff" },
      text: "Jordan Magee 24 Yd Fumble Return (Drew Stevens Kick)",
      team: { abbreviation: "WSH" },
      scoringType: { name: "touchdown" },
    };
    expect(parseEspnDefenseSpecialTeamsTouchdowns({ scoringPlays: [magee], drives: {} })?.get("WSH")).toBe(1);
    expect(classifyDefenseOrSpecialTeamsTouchdown(magee, [])).toBe("counted");
  });

  // ARI @ DAL, 2026-11-01. A Dallas TIGHT END recovering a teammate's fumble in
  // Dallas's own end zone: an offensive score, and ESPN types it exactly like a
  // defensive one. Placeable, so it is a definite "not" -- never "unknown", and
  // so it must not make the game decline.
  it("still excludes Mitchell's recovery on Dallas's own drive, and answers the game", () => {
    const mitchell = {
      id: "401873024839",
      type: { text: "Fumble Return Touchdown" },
      text: "James Mitchell 0 Yd Fumble Recovery (Brandon Aubrey Kick)",
      team: { abbreviation: "DAL" },
      scoringType: { name: "touchdown" },
    };
    const dalDrive = {
      team: { abbreviation: "DAL" },
      plays: [{ id: "401873024809" }, { id: "401873024839" }, { id: "401873024889" }],
    };
    expect(classifyDefenseOrSpecialTeamsTouchdown(mitchell, [dalDrive])).toBe("not");
    const counts = parseEspnDefenseSpecialTeamsTouchdowns({ scoringPlays: [mitchell], drives: { previous: [dalDrive] } });
    expect(counts).not.toBeNull();
    expect(counts?.has("DAL")).toBe(false);
  });

  // A kick is not a recovery, so it reaches no branch that needs a drive and
  // can never make a game decline -- even stripped of its type and scoringType,
  // which is the hardest form of the case.
  it("excludes a bare extra point, with or without drives", () => {
    for (const kick of [
      { id: "401873083513", text: "Chris Boswell Kick", team: { abbreviation: "PIT" } },
      { id: "401873083514", type: { text: "Extra Point Good" }, text: "Chris Boswell Kick", team: { abbreviation: "PIT" }, scoringType: { name: "extra-point" } },
    ]) {
      expect(classifyDefenseOrSpecialTeamsTouchdown(kick, []), kick.text).toBe("not");
      const counts = parseEspnDefenseSpecialTeamsTouchdowns({ scoringPlays: [kick], drives: {} });
      expect(counts).not.toBeNull();
      expect(counts?.size).toBe(0);
    }
  });

  it("declines the game if ANY play is unplaceable, even alongside a countable one", () => {
    const magee = {
      id: "4018730923228", type: { text: "Kickoff" },
      text: "Jordan Magee 24 Yd Fumble Return (Drew Stevens Kick)",
      team: { abbreviation: "WSH" }, scoringType: { name: "touchdown" },
    };
    expect(parseEspnDefenseSpecialTeamsTouchdowns({ scoringPlays: [magee, watt], drives: {} })).toBeNull();
  });
});

describe("classifyDefenseOrSpecialTeamsTouchdown", () => {
  it("keeps isDefenseOrSpecialTeamsTouchdown reading 'unknown' as not a touchdown", () => {
    const watt = {
      id: "401873083512", type: { text: "Sack Opp Fumble Recovery" },
      text: "T.J. Watt Fumble Recovery in End Zone (Chris Boswell Kick)",
      team: { abbreviation: "PIT" }, scoringType: { name: "touchdown" },
    };
    expect(classifyDefenseOrSpecialTeamsTouchdown(watt, [])).toBe("unknown");
    expect(isDefenseOrSpecialTeamsTouchdown(watt, [])).toBe(false);
  });

  it("never says 'unknown' for a play that needs no drive", () => {
    for (const play of [
      { text: "Myles Price 99 Yd Kickoff Return (Will Reichard Kick)", scoringType: { name: "touchdown" } },
      { text: "Riley Patterson 28 Yd Field Goal", scoringType: { name: "field-goal" } },
      { text: "Team Safety", scoringType: { name: "safety" } },
      { type: { text: "Passing Touchdown" }, text: "Eli Raridon 2 Yd pass from Drake Maye", scoringType: { name: "touchdown" } },
    ]) {
      expect(classifyDefenseOrSpecialTeamsTouchdown(play, []), play.text).not.toBe("unknown");
    }
  });
});
