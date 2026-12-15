import {
  clinchStatuses, clinchedSeedAtMost, REGULAR_SEASON_WEEKS,
  type BracketGame, type TeamLine,
} from "./playoffPicture";

/**
 * NFL style clinch letters for the Standings page, one per team at most:
 *   z  clinched the #1 seed
 *   *  clinched a first round bye (a top two seed)
 *   y  clinched the division title
 *   x  clinched a playoff spot
 * A team that has not clinched gets no letter, and neither does an eliminated
 * team. A champion also gets a trophy once the championship game is final, and
 * keeps its letter.
 *
 * The hierarchy is coherent because seeds 1-3 are the division winners and 4-6
 * the wild cards, so a clinched top two seed is always a clinched division too.
 */
export type ClinchLetter = "z" | "*" | "y" | "x";

export interface PlayoffBadge {
  letter: ClinchLetter | null;
  champion: boolean;
}

export const CLINCH_LETTER_MEANING: Record<ClinchLetter, string> = {
  z: "Clinched the #1 seed",
  "*": "Clinched a first round bye",
  y: "Clinched the division title",
  x: "Clinched a playoff spot",
};

export function playoffBadges(
  lines: readonly TeamLine[],
  throughWeek: number,
  bracket: readonly BracketGame[],
): Map<string, PlayoffBadge> {
  const badges = new Map<string, PlayoffBadge>();
  if (throughWeek < 1 || lines.length === 0) return badges;

  const weeksLeft = REGULAR_SEASON_WEEKS - throughWeek;
  const status = clinchStatuses(lines, weeksLeft);
  for (const line of lines) {
    const s = status.get(line.owner);
    let letter: ClinchLetter | null = null;
    if (s === "division" || s === "playoff") {
      if (clinchedSeedAtMost(lines, weeksLeft, line.owner, 1)) letter = "z";
      else if (clinchedSeedAtMost(lines, weeksLeft, line.owner, 2)) letter = "*";
      else letter = s === "division" ? "y" : "x";
    }
    badges.set(line.owner, { letter, champion: false });
  }

  const final = bracket.find(game => game.id === "final");
  if (final && final.final && final.winnerSeed !== null) {
    const winner = [final.top, final.bottom].find(side => side.seed === final.winnerSeed);
    const badge = winner?.owner ? badges.get(winner.owner) : undefined;
    if (badge) badge.champion = true;
  }
  return badges;
}
