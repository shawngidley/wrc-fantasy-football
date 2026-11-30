import { describe, expect, it } from "vitest";
import { findPlayerRowByName, isPlayerRosteredByName, makePlayerId, type PlayersRow } from "./rosterPlayerForTeam";

const rows: PlayersRow[] = [
  { id: "shawn-tampa-bay-buccaneers", team_id: null, name: "Tampa Bay Buccaneers", dropped_at: null },
  // Real Sep 17, 2026 data: the stored name carries a leading line break.
  { id: "keith--de-zhaun-stribling", team_id: "team-keith", name: "\nDe'Zhaun Stribling", dropped_at: null },
  { id: "jonas-deebo-samuel", team_id: null, name: "Deebo Samuel", dropped_at: null },
  { id: "keith-brock-bowers", team_id: "team-keith", name: "Brock Bowers", dropped_at: null },
];

describe("findPlayerRowByName", () => {
  it("matches a DST bid name to the full team name stored in players", () => {
    // The Free Agents list calls it "TB Buccaneers"; the players table row
    // is "Tampa Bay Buccaneers". Sep 17, 2026: an exact-name UPDATE missed
    // this and Millertime's winning bid never landed.
    expect(findPlayerRowByName(rows, "TB Buccaneers")?.id).toBe("shawn-tampa-bay-buccaneers");
  });

  it("tolerates a stray line break in the stored name", () => {
    expect(findPlayerRowByName(rows, "De'Zhaun Stribling")?.id).toBe("keith--de-zhaun-stribling");
  });

  it("ignores generational suffixes", () => {
    expect(findPlayerRowByName(rows, "Deebo Samuel Sr.")?.id).toBe("jonas-deebo-samuel");
  });

  it("returns null for a player who has never been rostered", () => {
    expect(findPlayerRowByName(rows, "Devaughn Vele")).toBeNull();
  });
});

describe("makePlayerId", () => {
  it("matches the open-waiver add convention", () => {
    expect(makePlayerId("team-keith", "Devaughn Vele")).toBe("keith-devaughn-vele");
    expect(makePlayerId("team-jonas", "Deebo Samuel Sr.")).toBe("jonas-deebo-samuel-sr");
  });
});


/**
 * The 49ers orphan. Two players rows exist for one defense, both normalizing to
 * "sf49ers": Jason's, created 2026-08-04 under the pool's then-current long
 * name and since dropped, and Dan's, created 2026-10-18 under the short name
 * the pool switched to. A pickup creates a new row rather than reusing the
 * dropped one, so the stale row stays behind with a null team_id forever.
 *
 * Resolving to the stale row makes a defense Dan currently holds look like a
 * free agent, which would let a FAAB bid be awarded over him and leave two rows
 * claiming one defense. loadPlayerRows has no guaranteed order of its own -- the
 * orphan's tuple already moved once when it was dropped -- so the preference
 * must hold whichever way round the rows arrive.
 */
describe("findPlayerRowByName with a duplicate orphan row", () => {
  const orphan: PlayersRow = {
    id: "jason-san-francisco-49ers", team_id: null, name: "San Francisco 49ers",
    dropped_at: "2026-10-15T13:00:52Z", created_at: "2026-08-04T03:51:32Z",
  };
  const held: PlayersRow = {
    id: "dan-sf-49ers", team_id: "team-dan", name: "SF 49ers",
    dropped_at: null, created_at: "2026-10-18T13:09:05Z",
  };

  it("returns the rostered row when the orphan comes first", () => {
    expect(findPlayerRowByName([orphan, held], "SF 49ers")?.id).toBe("dan-sf-49ers");
  });

  it("returns the rostered row when the orphan comes last", () => {
    expect(findPlayerRowByName([held, orphan], "SF 49ers")?.id).toBe("dan-sf-49ers");
  });

  it("returns the rostered row even when asked by the orphan's own spelling", () => {
    expect(findPlayerRowByName([orphan, held], "San Francisco 49ers")?.id).toBe("dan-sf-49ers");
    expect(findPlayerRowByName([held, orphan], "San Francisco 49ers")?.id).toBe("dan-sf-49ers");
  });

  // In the real 49ers pair the held row is ALSO the newer one, so that case
  // alone cannot tell the two rules apart. This is the mirror: the defense has
  // been held since the draft and the orphan was created later, by a pickup
  // that has since been dropped. Only "rostered beats unrostered" gets this
  // right; "newest wins" returns the orphan.
  it("prefers the rostered row even when the orphan is the newer one", () => {
    const heldSinceDraft: PlayersRow = {
      id: "scottm-new-england-patriots", team_id: "team-scottm", name: "New England Patriots",
      dropped_at: null, created_at: "2026-08-04T03:51:32Z",
    };
    const newerOrphan: PlayersRow = {
      id: "greg-ne-patriots", team_id: null, name: "NE Patriots",
      dropped_at: "2026-11-01T14:00:00Z", created_at: "2026-10-25T13:09:05Z",
    };
    expect(findPlayerRowByName([newerOrphan, heldSinceDraft], "NE Patriots")?.id).toBe("scottm-new-england-patriots");
    expect(findPlayerRowByName([heldSinceDraft, newerOrphan], "NE Patriots")?.id).toBe("scottm-new-england-patriots");
    expect(isPlayerRosteredByName([newerOrphan, heldSinceDraft], "NE Patriots")).toBe(true);
  });

  // Ids deliberately sort the opposite way to the dates, so falling back to id
  // order instead of created_at picks the stale row.
  it("prefers the newest row when neither is rostered, against id order", () => {
    const older: PlayersRow = { id: "aaron-sf-49ers", team_id: null, name: "SF 49ers", dropped_at: null, created_at: "2026-08-04T03:51:32Z" };
    const newer: PlayersRow = { id: "zane-san-francisco-49ers", team_id: null, name: "San Francisco 49ers", dropped_at: null, created_at: "2026-10-18T13:09:05Z" };
    expect(findPlayerRowByName([older, newer], "SF 49ers")?.id).toBe("zane-san-francisco-49ers");
    expect(findPlayerRowByName([newer, older], "SF 49ers")?.id).toBe("zane-san-francisco-49ers");
  });

  it("is stable when two unrostered rows have no created_at to separate them", () => {
    const a: PlayersRow = { id: "a-sf-49ers", team_id: null, name: "SF 49ers", dropped_at: null };
    const b: PlayersRow = { id: "b-san-francisco-49ers", team_id: null, name: "San Francisco 49ers", dropped_at: null };
    expect(findPlayerRowByName([a, b], "SF 49ers")?.id).toBe("a-sf-49ers");
    expect(findPlayerRowByName([b, a], "SF 49ers")?.id).toBe("a-sf-49ers");
  });

  it("still returns null for a name no row matches", () => {
    expect(findPlayerRowByName([orphan, held], "Chicago Bears")).toBeNull();
  });

  // What the FAAB award computes for each bid (scheduledFaabAward.ts), and what
  // bid validation rejects on (routers.ts). Both must see the defense as taken.
  describe("a defense held by one team, with an orphaned duplicate row present", () => {
    for (const [label, rows] of [
      ["orphan first", [orphan, held]],
      ["orphan last", [held, orphan]],
    ] as Array<[string, PlayersRow[]]>) {
      it(`the award reports it already rostered (${label})`, () => {
        const wonRow = findPlayerRowByName(rows, "SF 49ers");
        expect(Boolean(wonRow && wonRow.team_id)).toBe(true);
        expect(wonRow?.team_id).toBe("team-dan");
      });

      it(`bid validation reports it already rostered (${label})`, () => {
        expect(isPlayerRosteredByName(rows, "SF 49ers")).toBe(true);
        expect(isPlayerRosteredByName(rows, "San Francisco 49ers")).toBe(true);
      });
    }

    it("the award reads the held row's waiver clock, not the orphan's drop date", () => {
      // The orphan was dropped 2026-10-15; the held row never was. Reading the
      // orphan would apply a long-cleared waiver hold to a player who is not
      // actually on waivers at all.
      expect(findPlayerRowByName([orphan, held], "SF 49ers")?.dropped_at).toBeNull();
    });
  });
});

describe("isPlayerRosteredByName", () => {
  it("is false when every matching row is unrostered", () => {
    const rows: PlayersRow[] = [
      { id: "jason-san-francisco-49ers", team_id: null, name: "San Francisco 49ers", dropped_at: null },
      { id: "dan-sf-49ers", team_id: null, name: "SF 49ers", dropped_at: null },
    ];
    expect(isPlayerRosteredByName(rows, "SF 49ers")).toBe(false);
  });

  it("is false for a name no row matches", () => {
    expect(isPlayerRosteredByName([], "SF 49ers")).toBe(false);
  });

  it("matches across spelling variants the way the award does", () => {
    const rows: PlayersRow[] = [{ id: "shawn-tampa-bay-buccaneers", team_id: "team-shawn", name: "Tampa Bay Buccaneers", dropped_at: null }];
    expect(isPlayerRosteredByName(rows, "TB Buccaneers")).toBe(true);
  });

  // While findPlayerRowByName prefers a rostered row, asking "is the preferred
  // row rostered" and "is ANY matching row rostered" give the same answer. This
  // pins that equivalence: it is what lets the award's own
  // `wonRow && wonRow.team_id` check be correct, and if the preference rule
  // ever stops putting rostered rows first, this is the test that says so.
  it("agrees with the preferred row's own team_id across every row arrangement", () => {
    const orphan: PlayersRow = { id: "jason-san-francisco-49ers", team_id: null, name: "San Francisco 49ers", dropped_at: "2026-10-15T13:00:52Z", created_at: "2026-08-04T03:51:32Z" };
    const held: PlayersRow = { id: "dan-sf-49ers", team_id: "team-dan", name: "SF 49ers", dropped_at: null, created_at: "2026-10-18T13:09:05Z" };
    const newerOrphan: PlayersRow = { id: "greg-ne-patriots", team_id: null, name: "SF 49ers", dropped_at: null, created_at: "2026-11-25T13:09:05Z" };
    for (const rows of [[orphan, held], [held, orphan], [orphan, held, newerOrphan], [newerOrphan, held, orphan]]) {
      expect(isPlayerRosteredByName(rows, "SF 49ers")).toBe(Boolean(findPlayerRowByName(rows, "SF 49ers")?.team_id));
      expect(isPlayerRosteredByName(rows, "SF 49ers")).toBe(true);
    }
  });
});
