import { describe, expect, it } from "vitest";
import { buildBracket, seedField, type Division, type ResultRow, type TeamLine } from "./playoffPicture";
import { playoffBadges } from "./standingsBadges";

const DIV: Division[] = ["East", "Central", "West"];
const teams = Array.from({ length: 12 }, (_, i) => ({ owner: `O${i}`, teamName: `Team ${i}`, division: DIV[Math.floor(i / 4)] }));
const lines = (wins: number[]): TeamLine[] => wins.map((w, i) => ({ ...teams[i], wins: w, losses: 0, ptsFor: 1000 + i }));
const letters = (wins: number[], throughWeek: number, bracket = [] as ReturnType<typeof buildBracket>) => {
  const badges = playoffBadges(lines(wins), throughWeek, bracket);
  return Object.fromEntries(teams.map(t => [t.owner, badges.get(t.owner)?.letter ?? null]));
};

describe("playoffBadges", () => {
  // After week 14: seeds are O4, O9 (division winners, bye), O0 (division winner),
  // then wild cards O5, O10, O1. O11 (3 wins) is out.
  const finalWins = [20, 18, 17, 5, 25, 22, 10, 9, 12, 21, 19, 3];

  it("seeds the test field the way the letters below assume", () => {
    const seeds = seedField(lines(finalWins)).seeds;
    expect(seeds.map(s => s.line.owner)).toEqual(["O4", "O9", "O0", "O5", "O10", "O1"]);
  });

  it("gives the final field NFL letters: z for #1, * for the bye, y for a division winner, x for a wild card", () => {
    const result = letters(finalWins, 14);
    expect(result.O4).toBe("z");
    expect(result.O9).toBe("*");
    expect(result.O0).toBe("y");
    expect([result.O5, result.O10, result.O1]).toEqual(["x", "x", "x"]);
  });

  it("leaves everyone else blank, eliminated teams included", () => {
    const result = letters(finalWins, 14);
    for (const owner of ["O2", "O3", "O6", "O7", "O8", "O11"]) expect(result[owner]).toBeNull();
  });

  it("gives at most one letter per team", () => {
    const badges = playoffBadges(lines(finalWins), 14, []);
    const withLetters = [...badges.values()].filter(b => b.letter);
    expect(withLetters).toHaveLength(6); // exactly the six playoff teams
  });

  it("shows nothing before anyone has clinched", () => {
    const early = letters([2, 3, 1, 2, 3, 2, 1, 1, 2, 3, 2, 1], 1);
    expect(Object.values(early).every(letter => letter === null)).toBe(true);
  });

  it("shows nothing when no week is final yet", () => {
    expect(playoffBadges(lines(finalWins), 0, []).size).toBe(0);
  });

  it("can show the #1 seed and a bye clinched with two weeks to go", () => {
    // Two weeks left is up to 6 more wins for anyone (MAX_WINS_PER_WEEK is 3).
    const wins = [10, 10, 10, 10, 40, 10, 10, 10, 10, 30, 10, 10];
    const result = letters(wins, 12);
    expect(result.O4).toBe("z"); // 40 beats 30 + 6
    expect(result.O9).toBe("*"); // 30 stays ahead of every other team's best
  });

  it("only claims a clinch that cannot be undone", () => {
    // 36 is exactly what a rival could reach (30 + 6), and a tie goes against the leader.
    const wins = [10, 10, 10, 10, 36, 10, 10, 10, 10, 30, 10, 10];
    expect(letters(wins, 12).O4).not.toBe("z");
  });

  // A top two seed is always a division winner, since seeds 1-3 are the
  // division winners -- so "*" can never appear on a team that has not also
  // clinched its division.
  it("never gives the bye letter to a team that has not clinched its division", () => {
    for (const [wins, week] of [[finalWins, 14], [[10, 10, 10, 10, 40, 10, 10, 10, 10, 30, 10, 10], 12]] as Array<[number[], number]>) {
      const badges = playoffBadges(lines(wins), week, []);
      const seeds = seedField(lines(wins)).seeds;
      for (const [owner, badge] of badges) {
        if (badge.letter !== "*" && badge.letter !== "z") continue;
        expect(seeds.find(s => s.line.owner === owner)!.seed).toBeLessThanOrEqual(2);
      }
    }
  });

  describe("champion", () => {
    const seeds = seedField(lines(finalWins)).seeds;
    const owner = (n: number) => seeds[n - 1].line.owner;
    const game = (week: number, a: number, b: number, sa: number, sb: number, is_final = true): ResultRow =>
      ({ week, home_owner: owner(a), away_owner: owner(b), home_score: sa, away_score: sb, is_final });
    const through = [
      game(15, 3, 6, 120, 100), game(15, 4, 5, 120, 100),
      game(16, 1, 4, 130, 100), game(16, 2, 3, 100, 140),
    ];

    it("is nobody until the championship game is final", () => {
      const bracket = buildBracket(seeds, [...through, game(17, 1, 3, 90, 80, false)]);
      const badges = playoffBadges(lines(finalWins), 14, bracket);
      expect([...badges.values()].some(b => b.champion)).toBe(false);
    });

    it("is the winner of the championship game, who keeps their letter", () => {
      const bracket = buildBracket(seeds, [...through, game(17, 1, 3, 90, 120)]);
      const badges = playoffBadges(lines(finalWins), 14, bracket);
      const champions = [...badges.entries()].filter(([, b]) => b.champion).map(([o]) => o);
      expect(champions).toEqual([owner(3)]);
      expect(badges.get(owner(3))?.letter).toBe("y");
    });

    // Why the final.final check above is belt-and-braces today: buildBracket
    // only works out a winner for a game it has marked final, so an unfinished
    // championship cannot carry a winnerSeed in the first place. Pinned here,
    // because if that ever changed the check below becomes the only guard.
    it("buildBracket leaves an unfinished championship with no winner seed", () => {
      const bracket = buildBracket(seeds, [...through, game(17, 1, 3, 90, 80, false)]);
      const championship = bracket.find(g => g.id === "final")!;
      expect(championship.final).toBe(false);
      expect(championship.winnerSeed).toBeNull();
    });

    // And playoffBadges stands on its own: handed a bracket that claims a
    // winner on a game that is not final, it crowns nobody.
    it("ignores a winner seed on a championship game that is not final", () => {
      const bracket = buildBracket(seeds, [...through, game(17, 1, 3, 90, 120)]);
      const championship = bracket.find(g => g.id === "final")!;
      const tampered = bracket.map(g => (g.id === "final" ? { ...g, final: false } : g));
      expect(championship.winnerSeed).not.toBeNull(); // the seed is still there
      const badges = playoffBadges(lines(finalWins), 14, tampered);
      expect([...badges.values()].some(b => b.champion)).toBe(false);
    });

    it("is exactly one team, never two", () => {
      const bracket = buildBracket(seeds, [...through, game(17, 1, 3, 90, 120)]);
      const badges = playoffBadges(lines(finalWins), 14, bracket);
      expect([...badges.values()].filter(b => b.champion)).toHaveLength(1);
    });
  });
});
