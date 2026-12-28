import { describe, expect, it } from "vitest";
import { calculateWrcKickerPoints, getKickerEventsForPlayer, parseEspnKickerEvents } from "./espnKickerEvents";

describe("ESPN kicker play parsing", () => {
  const summary = {
    drives: {
      previous: [{ plays: [
        { type: { text: "Field Goal Good" }, text: "B.Aubrey 54 yard field goal is GOOD, Center-T.Sieg." },
        { type: { text: "Field Goal Missed" }, text: "B.Aubrey 47 yard field goal is No Good." },
        { type: { text: "Extra Point Good" }, text: "B.Aubrey extra point is GOOD." },
      ] }],
    },
  };

  it("parses exact field-goal yards and matches an abbreviated ESPN kicker name", () => {
    const events = getKickerEventsForPlayer(parseEspnKickerEvents(summary), "Brandon Aubrey");
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({ type: "fg", outcome: "made", yards: 54 });
    expect(events[1]).toMatchObject({ type: "fg", outcome: "missed", yards: 47 });
  });

  it("scores a 54-yard make, short miss, and made extra point under WRC rules", () => {
    const events = getKickerEventsForPlayer(parseEspnKickerEvents(summary), "Brandon Aubrey");
    expect(calculateWrcKickerPoints(events)).toBe(4.4);
  });

  // Confirmed live via server-side finalization logs: Eddy Pineiro made
  // a 20-yard and a 56-yard FG (7.6 pts) plus 3/3 XP (+3), for a real
  // total of 10.6 -- the previous Tank01-only server-side fallback
  // (no per-kick distance data, only an aggregate fgYds field that came
  // back empty) computed just 1.0 for this exact game, silently
  // dropping all FG credit. This is the scenario that motivated fetching
  // ESPN's play-by-play server-side instead of relying on Tank01 alone.
  it("reproduces the exact live Eddy Pineiro scenario: two made FGs plus 3/3 XP", () => {
    const events = [
      { playerName: "E.Pineiro", type: "fg" as const, outcome: "made" as const, yards: 20, text: "20 yard field goal is GOOD" },
      { playerName: "E.Pineiro", type: "fg" as const, outcome: "made" as const, yards: 56, text: "56 yard field goal is GOOD" },
    ];
    const rawStats = { Kicking: { xpMade: 3, xpAttempts: 3 } };
    expect(calculateWrcKickerPoints(events, rawStats)).toBe(10.6);
  });
});

describe("calculateWrcKickerPoints with rawStats (XP scoring)", () => {
  it("adds XP points from rawStats when the events array is missing the XP play entirely", () => {
    // Reproduces the exact bug found live: ESPN's play-by-play text for
    // this specific XP didn't match the parser's regex, so the events
    // array only ever contained the FG -- rawStats.Kicking.xpMade should
    // still correctly add the made XP's point.
    const fgOnlyEvents = [{ playerName: "A.Borregales", type: "fg" as const, outcome: "made" as const, yards: 50, text: "50 yard field goal is GOOD" }];
    const rawStats = { Kicking: { xpMade: 1, xpAttempts: 1 } };
    // 50yd FG = 50*0.1 = 5.0, plus 1 made XP = +1 -> 6.0 total
    expect(calculateWrcKickerPoints(fgOnlyEvents, rawStats)).toBe(6.0);
  });

  it("still scores FG-only points correctly when rawStats has no kicking data", () => {
    const fgOnlyEvents = [{ playerName: "A.Borregales", type: "fg" as const, outcome: "made" as const, yards: 50, text: "50 yard field goal is GOOD" }];
    expect(calculateWrcKickerPoints(fgOnlyEvents, {})).toBe(5.0);
  });

  it("correctly counts a missed XP as -2 via rawStats", () => {
    const noEvents: import("./espnKickerEvents").KickerPlayEvent[] = [];
    const rawStats = { Kicking: { xpMade: 1, xpAttempts: 2 } }; // 1 made, 1 missed
    // 1 made (+1) + 1 missed (-2) = -1
    expect(calculateWrcKickerPoints(noEvents, rawStats)).toBe(-1);
  });

  it("falls back to event-based XP scoring when rawStats has no Kicking data at all", () => {
    const events = [{ playerName: "A.Borregales", type: "xp" as const, outcome: "made" as const, yards: null, text: "extra point is GOOD" }];
    expect(calculateWrcKickerPoints(events, {})).toBe(1);
  });

  it("prefers rawStats XP data over the events array's XP data when both are present", () => {
    // If both sources somehow disagree, rawStats (the reliable, structured
    // source) should win rather than the fallible text-parsed one.
    const events = [{ playerName: "A.Borregales", type: "xp" as const, outcome: "missed" as const, yards: null, text: "extra point is NO GOOD" }];
    const rawStats = { Kicking: { xpMade: 1, xpAttempts: 1 } }; // rawStats says it was actually made
    expect(calculateWrcKickerPoints(events, rawStats)).toBe(1);
  });
});

describe("repeated identical kicks", () => {
  // Real play text from SF @ DAL on 2026-11-15, where Brandon Aubrey made two
  // 52-yard field goals with the same center and holder. ESPN's text for the
  // two kicks is byte-identical, which is what the old text-only dedup key
  // collapsed into a single event.
  const fg = "B.Aubrey 52 yard field goal is GOOD, Center-T.Sieg, Holder-B.Anger.";

  it("keeps both of two identical 52-yard field goals (no ids)", () => {
    const events = parseEspnKickerEvents({ drives: { previous: [
      { plays: [{ type: { text: "Field Goal Good" }, text: fg }] },
      { plays: [{ type: { text: "Field Goal Good" }, text: fg }] },
    ] } });
    expect(events.filter(e => e.type === "fg")).toHaveLength(2);
    expect(calculateWrcKickerPoints(events)).toBe(10.4);
  });

  it("keeps both kicks when ESPN gives each play an id", () => {
    const events = parseEspnKickerEvents({ drives: { previous: [{ plays: [
      { id: "1", type: { text: "Field Goal Good" }, text: fg },
      { id: "2", type: { text: "Field Goal Good" }, text: fg },
    ] }] } });
    expect(events).toHaveLength(2);
  });

  // The shape the live endpoint actually returns, verified against
  // summary?event=401873065 on 2026-11-16: no top-level `plays` array at all,
  // and every drive play carrying its own id. This is the production path, so
  // the points below are what official finalization now records.
  it("scores the real SF @ DAL payload shape: two 52-yard makes, not one", () => {
    const events = parseEspnKickerEvents({ drives: { previous: [
      { plays: [
        { id: "401873063455", type: { text: "Field Goal Good" }, text: fg },
        { id: "401873063460", type: { text: "Punt" }, text: "B.Anger punts 44 yards to SF 20." },
      ] },
      { plays: [{ id: "401873063881", type: { text: "Field Goal Good" }, text: fg }] },
    ] } });
    expect(getKickerEventsForPlayer(events, "Brandon Aubrey")).toHaveLength(2);
    // 52 * 0.1 twice. The old parser returned 5.2 -- a whole kick's worth of
    // points missing from a finalized week.
    expect(calculateWrcKickerPoints(events)).toBe(10.4);
  });

  it("still drops a play listed in both plays and drives", () => {
    const play = { id: "9", type: { text: "Field Goal Good" }, text: fg };
    const events = parseEspnKickerEvents({ plays: [play], drives: { previous: [{ plays: [play] }] } });
    expect(events).toHaveLength(1);
  });

  it("still drops an id-less play listed in both lists", () => {
    const play = { type: { text: "Field Goal Good" }, text: fg };
    const events = parseEspnKickerEvents({ plays: [play, play], drives: { previous: [{ plays: [play, play] }] } });
    expect(events).toHaveLength(2);
  });

  // Counting repeats per list, rather than across the concatenation, is what
  // makes the line above work. If one list holds fewer copies than the other,
  // the answer must be the larger count, not the sum and not the smaller.
  it("takes the larger count when the two lists disagree about how many copies there are", () => {
    const play = { type: { text: "Field Goal Good" }, text: fg };
    const events = parseEspnKickerEvents({ plays: [play], drives: { previous: [{ plays: [play, play] }] } });
    expect(events).toHaveLength(2);
  });

  it("tags every parsed event with a playKey so callers can dedupe across games", () => {
    const events = parseEspnKickerEvents({ drives: { previous: [{ plays: [
      { id: "1", type: { text: "Field Goal Good" }, text: fg },
      { id: "2", type: { text: "Field Goal Good" }, text: fg },
    ] }] } });
    expect(events.map(e => e.playKey)).toEqual(["id:1", "id:2"]);
  });
});

/**
 * Every play text below is real, captured from ESPN's play-by-play for the 2026
 * season (209 completed games, weeks 1-15).
 */
describe("blocked and nullified field goals", () => {
  const summary = (plays: Array<{ id: string; text: string; type: string }>) =>
    ({ drives: { previous: [{ plays: plays.map(p => ({ id: p.id, text: p.text, type: { text: p.type } })) }] } });

  it("counts a blocked field goal as a missed kick", () => {
    const events = parseEspnKickerEvents(summary([
      { id: "1", type: "Blocked Field Goal", text: "C.Santos 23 yard field goal is BLOCKED (I.Rodgers), Center-B.Gardner, Holder-T.Taylor, recovered by CHI-T.Taylor at MIN 12." },
    ]));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "fg", outcome: "missed", yards: 23 });
  });

  it("charges the usual 2 point miss for a blocked kick of 49 yards or less, and nothing at 50 or more", () => {
    const blocked = (yards: number) => parseEspnKickerEvents(summary([
      { id: "1", type: "Blocked Field Goal", text: `A.Kicker ${yards} yard field goal is BLOCKED (X.Rusher), Center-C.Snap, Holder-H.Hold.` },
    ]));
    expect(calculateWrcKickerPoints(blocked(47))).toBe(-2);
    expect(calculateWrcKickerPoints(blocked(59))).toBe(0);
  });

  it("ignores a kick nullified by a penalty, and still counts the re-kick", () => {
    // Week 1, MIA @ LV. Before the guard, M.Gay was paid for both the wiped-out
    // 25-yarder and the 30-yard re-kick.
    const events = parseEspnKickerEvents(summary([
      { id: "1", type: "Penalty", text: "M.Gay 25 yard field goal is GOOD, NULLIFIED by Penalty, Center-A.Ward, Holder-A.Cole.PENALTY on LV-C.Rogers, Offensive Offside, 5 yards, enforced at MIA 7 - No Play." },
      { id: "2", type: "Field Goal Good", text: "M.Gay 30 yard field goal is GOOD, Center-A.Ward, Holder-A.Cole." },
    ]));
    expect(events).toHaveLength(1);
    expect(events[0].yards).toBe(30);
    expect(calculateWrcKickerPoints(events)).toBeCloseTo(3, 5);
  });

  // Week 6, BAL @ CLE: the real text never says "NULLIFIED" -- only
  // "- No Play." -- so this is what makes that half of the guard load-bearing.
  it("ignores a blocked kick that a penalty nullified, which says only No Play", () => {
    const events = parseEspnKickerEvents(summary([
      { id: "1", type: "Penalty", text: "A.Szmyt 42 yard field goal is BLOCKED (K.Martin), Center-R.Sunahara, Holder-C.Bojorquez, RECOVERED by BLT-T.Jones at BLT 23.PENALTY on BLT-K.Martin, Defensive Offside, 5 yards, enforced at BLT 23 - No Play." },
    ]));
    expect(events).toHaveLength(0);
  });

  it("ignores a nullified extra point, which also says only No Play", () => {
    // Week 11, NYJ @ LAC. Parsed as a real XP before the guard.
    const events = parseEspnKickerEvents(summary([
      { id: "1", type: "Penalty", text: "C.Dicker extra point is GOOD, Center-J.Harris, Holder-J.Scott.\nPENALTY on LAC-C.Strange, Unnecessary Roughness, 15 yards, enforced at NYJ 15 - No Play." },
    ]));
    expect(events).toHaveLength(0);
  });

  // The guard's false-positive risk, and the larger group: a DECLINED penalty
  // leaves the kick standing. 31 real plays in 2026 mention a declined penalty
  // beside a kick that counted, so the guard must not reach them.
  it("still counts a kick whose penalty was declined", () => {
    const events = parseEspnKickerEvents(summary([
      { id: "1", type: "Field Goal Good", text: "W.Lutz 53 yard field goal is GOOD, Center-M.Fraboni, Holder-J.Crawshaw.\nPenalty on SEA-E.Jones, Leverage, declined." },
      { id: "2", type: "Field Goal Good", text: "B.Aubrey 55 yard field goal is GOOD, Center-T.Sieg, Holder-B.Anger.Penalty on PHI, Illegal Formation, declined." },
    ]));
    expect(events).toHaveLength(2);
    expect(events.map(e => e.outcome)).toEqual(["made", "made"]);
    expect(calculateWrcKickerPoints(events)).toBeCloseTo(10.8, 5);
  });

  // Across all 209 completed games of 2026, every nullified kick says
  // "- No Play.", and nine of the fourteen also say "NULLIFIED by Penalty" --
  // so the "nullified" half of the guard catches nothing the "no play" half
  // does not. It is kept as insurance against ESPN's wording drifting, and
  // pinned here so it is load-bearing rather than dead weight. This exact
  // shape, a nullified kick with no trailing "- No Play.", was NOT observed
  // this season; the prefix is real, the missing suffix is the hypothetical.
  it("ignores a kick marked NULLIFIED even if the text never says No Play", () => {
    const events = parseEspnKickerEvents(summary([
      { id: "1", type: "Penalty", text: "M.Gay 25 yard field goal is GOOD, NULLIFIED by Penalty, Center-A.Ward, Holder-A.Cole." },
    ]));
    expect(events).toHaveLength(0);
  });

  it("still reads ordinary made and missed kicks", () => {
    const events = parseEspnKickerEvents(summary([
      { id: "1", type: "Field Goal Good", text: "A.Kicker 40 yard field goal is GOOD, Center-C.Snap, Holder-H.Hold." },
      { id: "2", type: "Field Goal Missed", text: "A.Kicker 45 yard field goal is No Good, Wide Left, Center-C.Snap, Holder-H.Hold." },
    ]));
    expect(events.map(e => e.outcome)).toEqual(["made", "missed"]);
  });
});

describe("blocked field goal returned for a touchdown", () => {
  // Real shape from SF @ LAC, Week 15 (event 401873124): ESPN folds the blocked
  // attempt into the return, names the RETURNER, and gives no kick distance.
  // Verified against the live payload -- there is no separate "E.Pineiro ... is
  // BLOCKED" play for it, so the blocked kick is invisible without this branch.
  const game = (kickPlays: Array<{ id: string; text: string; type: string }>, blocked?: { yardsToEndzone?: number }) => ({
    drives: {
      previous: [{
        team: { abbreviation: "SF" },
        plays: [
          ...kickPlays.map(p => ({ id: p.id, text: p.text, type: { text: p.type } })),
          { id: "9", type: { text: "Blocked Field Goal Touchdown" }, text: "Donte Jackson 54 Yd Return of Blocked Field Goal (Two-Point Pass Conversion Failed)", start: blocked },
        ],
      }],
    },
  });
  const pineiroKicks = [
    { id: "1", type: "Field Goal Missed", text: "E.Pineiro 52 yard field goal is No Good, Hit Right Upright, Center-J.Weeks, Holder-C.Waitman." },
    { id: "2", type: "Field Goal Good", text: "E.Pineiro 25 yard field goal is GOOD, Center-J.Weeks, Holder-C.Waitman." },
  ];

  it("charges the kicker a missed field goal, with the distance worked out from the field position", () => {
    const events = parseEspnKickerEvents(game(pineiroKicks, { yardsToEndzone: 22 }));
    const blocked = events.find(e => e.text.includes("Return of Blocked"));
    // 22 to the end zone plus 18. ESPN states 52 and 25 for the other two kicks
    // in this same game, whose yardsToEndzone are 33 and 7, so +18 and +19 --
    // the real kick was 40 or 41, and either is far enough inside 49 that the
    // penalty applies regardless.
    expect(blocked).toMatchObject({ type: "fg", outcome: "missed", yards: 40 });
    expect(getKickerEventsForPlayer(events, "Eddy Pineiro")).toContain(blocked);
    expect(getKickerEventsForPlayer(events, "Donte Jackson")).toHaveLength(0);
  });

  it("takes 2 points off, and nothing when the kick was 50 yards or more", () => {
    const short = parseEspnKickerEvents(game(pineiroKicks, { yardsToEndzone: 22 }));
    const long = parseEspnKickerEvents(game(pineiroKicks, { yardsToEndzone: 40 }));
    const base = calculateWrcKickerPoints(parseEspnKickerEvents(game(pineiroKicks, undefined)));
    expect(calculateWrcKickerPoints(short)).toBeCloseTo(base - 2, 5);
    expect(calculateWrcKickerPoints(long)).toBeCloseTo(base, 5);
  });

  it("does nothing when the kicker cannot be identified or the field position is missing", () => {
    expect(parseEspnKickerEvents(game([], { yardsToEndzone: 22 }))).toHaveLength(0);
    const events = parseEspnKickerEvents(game(pineiroKicks, undefined));
    expect(events.some(e => e.text.includes("Return of Blocked"))).toBe(false);
  });

  it("does not guess when the team used two kickers", () => {
    const two = [...pineiroKicks, { id: "3", type: "Field Goal Good", text: "J.Other 30 yard field goal is GOOD." }];
    const events = parseEspnKickerEvents(game(two, { yardsToEndzone: 22 }));
    expect(events.some(e => e.text.includes("Return of Blocked"))).toBe(false);
  });

  // The returner's team must never be charged: the play sits inside the KICKING
  // team's drive, which is the only reason the attribution is sound.
  it("charges the kicking team's kicker, not a kicker on the returning team", () => {
    const summary = {
      drives: {
        previous: [
          { team: { abbreviation: "LAC" }, plays: [{ id: "5", type: { text: "Field Goal Good" }, text: "C.Dicker 48 yard field goal is GOOD, Center-J.Harris, Holder-J.Scott." }] },
          { team: { abbreviation: "SF" }, plays: [
            ...pineiroKicks.map(p => ({ id: p.id, text: p.text, type: { text: p.type } })),
            { id: "9", type: { text: "Blocked Field Goal Touchdown" }, text: "Donte Jackson 54 Yd Return of Blocked Field Goal (Two-Point Pass Conversion Failed)", start: { yardsToEndzone: 22 } },
          ] },
        ],
      },
    };
    const events = parseEspnKickerEvents(summary);
    expect(getKickerEventsForPlayer(events, "Eddy Pineiro").some(e => e.text.includes("Return of Blocked"))).toBe(true);
    expect(getKickerEventsForPlayer(events, "Cameron Dicker").some(e => e.text.includes("Return of Blocked"))).toBe(false);
    expect(getKickerEventsForPlayer(events, "Cameron Dicker")).toHaveLength(1);
  });
});

/**
 * ESPN prefixes a kick with any eligibility report on that down, which happens
 * in the heavy formations used at the goal line and at the end of a half. Every
 * text below is real, from 2026.
 */
describe("a kick whose play text starts with an eligibility report", () => {
  const game = (text: string) => ({ drives: { previous: [{ team: { abbreviation: "JAX" }, plays: [{ id: "1", type: { text: "Field Goal Good" }, text }] }] } });

  it("credits the kicker, not the lineman who reported eligible", () => {
    // Week 16, JAX @ DAL: showed Cam Little 8.5 instead of 13.5.
    const events = parseEspnKickerEvents(game("R.Hainsey reported in as eligible.  C.Little 50 yard field goal is GOOD, Center-R.Matiscik, Holder-L.Cooke."));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ playerName: "C. Little", type: "fg", outcome: "made", yards: 50 });
    expect(getKickerEventsForPlayer(events, "Cam Little")).toHaveLength(1);
    expect(getKickerEventsForPlayer(events, "Robert Hainsey")).toHaveLength(0);
    expect(calculateWrcKickerPoints(events)).toBeCloseTo(5, 5);
  });

  it("handles two linemen reporting, which reads as one longer sentence", () => {
    for (const [text, kicker, yards] of [
      ["L.Borom and B.Miller reported in as eligible.  J.Bates 22 yard field goal is GOOD, Center-S.Daly, Holder-J.Fox.", "Jake Bates", 22],
      ["Y.Black and T.Fautanu reported in as eligible.  C.Boswell 20 yard field goal is GOOD, Center-C.Kuntz, Holder-C.Johnston.", "Chris Boswell", 20],
    ] as Array<[string, string, number]>) {
      const events = parseEspnKickerEvents(game(text));
      expect(events, text).toHaveLength(1);
      expect(getKickerEventsForPlayer(events, kicker).map(e => e.yards), kicker).toEqual([yards]);
    }
  });

  // The ordinary shapes must keep working -- these are the other 880 texts.
  it("still reads a kick with no prefix, including a leading space", () => {
    expect(parseEspnKickerEvents(game("C.Santos 23 yard field goal is BLOCKED (I.Rodgers), Center-B.Gardner, Holder-T.Taylor."))[0])
      .toMatchObject({ playerName: "C. Santos", outcome: "missed", yards: 23 });
    expect(parseEspnKickerEvents(game(" B.Aubrey 59 yard field goal is BLOCKED (K.Jackson), Center-T.Sieg, Holder-B.Anger."))[0])
      .toMatchObject({ playerName: "B. Aubrey", outcome: "missed", yards: 59 });
    expect(parseEspnKickerEvents(game("E.Pineiro 52 yard field goal is No Good, Hit Right Upright, Center-J.Weeks, Holder-C.Waitman."))[0])
      .toMatchObject({ playerName: "E. Pineiro", outcome: "missed", yards: 52 });
  });

  // Every one of the 883 field-goal texts this season writes the kicker as
  // "C.Little", one token. ESPN is not uniform though -- the blocked-return
  // play it publishes reads "Donte Jackson 54 Yd Return of Blocked Field Goal",
  // a full name -- so the pattern tolerates a second token. Pinned here so the
  // tolerance is deliberate rather than dead weight.
  it("reads a kicker written as a full name, with or without a prefix", () => {
    expect(parseEspnKickerEvents(game("Cam Little 50 yard field goal is GOOD, Center-R.Matiscik, Holder-L.Cooke."))[0])
      .toMatchObject({ playerName: "Cam Little", outcome: "made", yards: 50 });
    expect(parseEspnKickerEvents(game("R.Hainsey reported in as eligible.  Cam Little 50 yard field goal is GOOD."))[0])
      .toMatchObject({ playerName: "Cam Little", outcome: "made", yards: 50 });
  });

  it("still ignores a kick a penalty wiped out, prefix or not", () => {
    expect(parseEspnKickerEvents(game("R.Hainsey reported in as eligible.  C.Little 50 yard field goal is GOOD, NULLIFIED by Penalty. - No Play."))).toHaveLength(0);
  });

  it("does not let the prefix change the yardage or the outcome", () => {
    const plain = parseEspnKickerEvents(game("C.Little 50 yard field goal is GOOD, Center-R.Matiscik, Holder-L.Cooke."))[0];
    const prefixed = parseEspnKickerEvents(game("R.Hainsey reported in as eligible.  C.Little 50 yard field goal is GOOD, Center-R.Matiscik, Holder-L.Cooke."))[0];
    expect(prefixed.yards).toBe(plain.yards);
    expect(prefixed.outcome).toBe(plain.outcome);
    expect(prefixed.playerName).toBe(plain.playerName);
  });
});

/**
 * ESPN almost never gives an extra point a play of its own: it appends it to
 * the touchdown. Every text below is real, from 2026.
 */
describe("an extra point appended to the touchdown play", () => {
  const game = (text: string, type = "Passing Touchdown") =>
    ({ drives: { previous: [{ team: { abbreviation: "PIT" }, plays: [{ id: "1", type: { text: type }, text }] }] } });

  it("credits the kicker, not the touchdown description", () => {
    const events = parseEspnKickerEvents(game("(Shotgun) M.Rudolph pass deep left to D.Metcalf for 22 yards, TOUCHDOWN. C.Boswell extra point is GOOD, Center-C.Kuntz, Holder-C.Johnston."));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ playerName: "C. Boswell", type: "xp", outcome: "made" });
    expect(getKickerEventsForPlayer(events, "Chris Boswell")).toHaveLength(1);
  });

  // Week 12, DEN @ PIT. Several sentences before the kick, so the anchor has
  // to take the LAST one. Stopping at the first that fits produced the name
  // "TOUCHDOWN. C.Boswell", which matches no kicker.
  it("takes the last sentence boundary when the play has several", () => {
    const events = parseEspnKickerEvents(game("(Shotgun) B.Nix sacked at DEN 6 for -13 yards. FUMBLES, RECOVERED by PIT-T.Watt at DEN -3. TOUCHDOWN. C.Boswell extra point is GOOD, Center-C.Kuntz, Holder-C.Johnston.", "Sack Opp Fumble Recovery"));
    expect(events.map(e => e.playerName)).toEqual(["C. Boswell"]);
    expect(getKickerEventsForPlayer(events, "Chris Boswell")).toHaveLength(1);
  });

  it("reaches the kicker through an eligibility report as well", () => {
    const events = parseEspnKickerEvents(game("L.Newman and J.Simmons reported in as eligible.  D.Swift left end for 1 yard, TOUCHDOWN. C.Santos extra point is GOOD, Center-S.Daly, Holder-T.Taylor.", "Rushing Touchdown"));
    expect(getKickerEventsForPlayer(events, "Cairo Santos").map(e => e.outcome)).toEqual(["made"]);
  });

  it("brings a missed extra point to the kicker, which is a 2 point penalty", () => {
    const events = parseEspnKickerEvents(game("J.Allen left guard for 1 yard, TOUCHDOWN. T.Bass extra point is No Good, Wide Left, Center-R.Ferguson, Holder-S.Martin.", "Rushing Touchdown"));
    expect(getKickerEventsForPlayer(events, "Tyler Bass")).toMatchObject([{ type: "xp", outcome: "missed" }]);
    // Scored from events only; in production the provider's totals win.
    expect(calculateWrcKickerPoints(events)).toBeCloseTo(-2, 5);
  });

  it("still takes extra points from the provider's totals when it has them", () => {
    const events = parseEspnKickerEvents(game("J.Allen left guard for 1 yard, TOUCHDOWN. T.Bass extra point is No Good, Center-R.Ferguson, Holder-S.Martin.", "Rushing Touchdown"));
    expect(calculateWrcKickerPoints(events, { Kicking: { xpMade: "3", xpAttempts: "3" } } as never)).toBeCloseTo(3, 5);
  });

  it("still ignores an extra point a penalty wiped out", () => {
    const events = parseEspnKickerEvents(game("C.Dicker extra point is GOOD, Center-J.Harris, Holder-J.Scott.\nPENALTY on LAC-C.Strange, Unnecessary Roughness, 15 yards, enforced at NYJ 15 - No Play.", "Penalty"));
    expect(events).toHaveLength(0);
  });

  // The multi-sentence anchoring must not disturb field goals, which were
  // already correct. Both of these are real plays from the same game.
  it("leaves field goals in the same game alone", () => {
    expect(parseEspnKickerEvents(game(" C.Boswell 47 yard field goal is GOOD, Center-C.Kuntz, Holder-C.Johnston.", "Field Goal Good"))[0])
      .toMatchObject({ playerName: "C. Boswell", type: "fg", outcome: "made", yards: 47 });
    expect(parseEspnKickerEvents(game("C.Boswell 33 yard field goal is GOOD, Center-C.Kuntz, Holder-C.Johnston.", "Field Goal Good"))[0])
      .toMatchObject({ playerName: "C. Boswell", type: "fg", outcome: "made", yards: 33 });
  });
});
