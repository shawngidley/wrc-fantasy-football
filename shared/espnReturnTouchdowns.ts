/**
 * Defensive and special-teams touchdowns per team, read from an ESPN game
 * summary, as the authoritative count for WRC D/ST scoring (+6 each).
 *
 * Why ESPN rather than the stat provider: Tank01's D/ST block carries `defTD`,
 * which counts only touchdowns the defense itself scored, so a kickoff return,
 * punt return or blocked kick returned for a score was credited to the returner
 * as a player and never reached the D/ST line -- WRC's published rules award
 * those to the D/ST ("Defensive/ST Touchdown: +6" on the Rules page). Worse,
 * Tank01's combined `defensiveOrSpecialTeamsTds` is not reliable: for
 * ATL @ MIN on 2026-11-29 it reported 2 for a single touchdown (Myles Price's
 * 99-yard kickoff return, the only non-offensive score in the game), paying
 * that defense 12 points instead of 6.
 *
 * So this does not top up the provider's number, it REPLACES it: ESPN's own
 * scoring-play list is the count. That also makes the operation idempotent --
 * re-running it on every live poll over a line kept from an earlier poll cannot
 * accumulate, which a "+= returns" top-up had to guard against with a marker.
 *
 * Both the live scoring page and weekly finalization read it, so the two agree
 * and a change here moves finalized scores and standings, not just the display.
 */

export type EspnScoringPlay = {
  id?: string | number;
  type?: { text?: string; abbreviation?: string };
  text?: string;
  team?: { abbreviation?: string };
  scoringType?: { name?: string };
};

/**
 * ESPN's own count of every defensive or special-teams touchdown, per scoring
 * team: interception returns, fumble returns, kickoff and punt returns, blocked
 * kicks returned for a score, and a fumble recovered in the opponent's end zone.
 * This is the count WRC scores (+6 each).
 *
 * Returns null when the summary has no scoringPlays list at all, meaning "ESPN
 * did not tell us", so callers keep the provider's numbers. An empty list is a
 * real answer: no scores yet, so every team has zero.
 */
export function parseEspnDefenseSpecialTeamsTouchdowns(summary: unknown): Map<string, number> | null {
  const root = summary as
    | { scoringPlays?: EspnScoringPlay[]; drives?: { previous?: EspnDrive[]; current?: EspnDrive } }
    | null
    | undefined;
  if (!root || !Array.isArray(root.scoringPlays)) return null;
  // The drive in progress is not in `previous` yet, and a defensive score can
  // be read off scoringPlays before its drive closes -- live, the summary of a
  // game whose first drive is still running carries `drives: {}` outright. So
  // look in both before concluding a play cannot be placed.
  const drives = [
    ...(Array.isArray(root.drives?.previous) ? root.drives!.previous! : []),
    ...(root.drives?.current ? [root.drives.current] : []),
  ];
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  for (const play of root.scoringPlays) {
    const verdict = classifyDefenseOrSpecialTeamsTouchdown(play, drives);
    // "unknown" means a bare fumble recovery whose drive we could not find, so
    // we cannot say whose end zone it was. Returning counts anyway would give
    // this team an explicit 0 that REPLACES the provider's correct number and
    // silently costs a real touchdown its 6 points. Give up on the whole game
    // instead: null means "ESPN did not tell us", and every caller then keeps
    // the provider's figures. Losing the override for one game is the cheap
    // failure; inventing a zero is the expensive one.
    if (verdict === "unknown") return null;
    if (verdict !== "counted") continue;
    const team = (play.team?.abbreviation ?? "").trim().toUpperCase();
    if (!team) continue;
    const key =
      play.id !== undefined && play.id !== null && String(play.id) !== ""
        ? `id:${play.id}`
        : `text:${team}|${play.text ?? ""}|${seen.size}`;
    if (seen.has(key)) continue;
    seen.add(key);
    counts.set(team, (counts.get(team) ?? 0) + 1);
  }
  return counts;
}

/** Scoring-play types that are an OFFENSIVE score, however the text reads. */
const OFFENSIVE_SCORE_TYPE = /^(passing|rushing|receiving)\b/;

/**
 * A score the defense or special teams is credited with, but NOT a touchdown:
 * WRC pays a safety separately and a defensive two-point conversion not at all.
 * Checked against both type and text because a defensive two-point return would
 * otherwise match the return vocabulary below and be paid as a 6-point score.
 */
const NOT_A_TOUCHDOWN = /\bsafety\b|conversion/;

/**
 * How the play text names a score the defense or special teams produced. This
 * is the primary test, NOT the play's type, because ESPN's type is unreliable
 * in both directions. Across all 178 completed games of 2026:
 *
 *  - Three types that never contain the word "touchdown" carry one anyway:
 *    "Sack Opp Fumble Recovery" (3), "Kickoff" (1) -- both reading
 *    "... Yd Fumble Return (... Kick)" -- and see the end-zone case below.
 *  - One interception return for a touchdown (Jaden Dugger, LB, SF, week 9) is
 *    typed "Fumble Recovery (Own)", which would exclude it as an offensive
 *    score if the type were trusted over the text.
 *
 * Since this count now OVERRIDES the provider's rather than adding to it,
 * missing one costs that defense the whole 6 points it should have had.
 */
const DEFENSE_RETURN_TEXT =
  /(interception|fumble|kickoff|kick|punt)\s+return|returns? the (kickoff|kick|punt)|return of blocked|blocked (punt|field goal)|missed field goal return/;

/**
 * A fumble recovered in the end zone and scored, with no return. The text alone
 * cannot say whose end zone: a defender scooping a loose ball in the opponent's
 * end zone scores for his D/ST, while an offensive player recovering a teammate's
 * fumble in his own end zone scores for the offense, and ESPN writes both as a
 * bare "Fumble Recovery". It does not reliably type the offensive one as
 * "Fumble Recovery (Own)" either -- week 8's James Mitchell (TE, DAL) recovery
 * is typed "Fumble Return Touchdown", exactly like week 5's Gracen Halton (DT,
 * SF) defensive one. So these are settled by possession instead, below.
 */
const ENDZONE_RECOVERY_TEXT = /fumble recovery/;

export type EspnDrive = { team?: { abbreviation?: string }; plays?: { id?: string | number }[] };

/**
 * Whether the drive this play belongs to was the SCORING team's own offense,
 * which makes the score an offensive one. Returns undefined when the play
 * cannot be placed in a drive, so the caller does not read "not found" as "not
 * the scoring team's".
 */
function scoredOnOwnOffensiveDrive(play: EspnScoringPlay, drives: EspnDrive[]): boolean | undefined {
  const playId = String(play.id ?? "");
  if (playId === "") return undefined;
  const team = (play.team?.abbreviation ?? "").trim().toUpperCase();
  for (const drive of drives) {
    if (!(drive.plays ?? []).some((p) => String(p.id ?? "") === playId)) continue;
    const offense = (drive.team?.abbreviation ?? "").trim().toUpperCase();
    if (offense === "") return undefined;
    return offense === team;
  }
  return undefined;
}

/**
 * What a scoring play is, as far as D/ST touchdowns go:
 *
 *  - "counted"  a touchdown the defense or special teams produced, +6.
 *  - "not"      definitely not one: a field goal, a safety, an offensive score.
 *  - "unknown"  a bare fumble recovery we cannot attribute, because the play is
 *               in no drive we were given. The text cannot say whose end zone
 *               it was, so neither counting it nor zeroing it is defensible --
 *               the caller has to decline to answer for the game.
 *
 * Only the bare-recovery branch can return "unknown". A play whose text names a
 * return or a blocked kick is settled on the text alone and never needs a
 * drive, which is what keeps Jordan Magee's week 12 fumble return (typed
 * "Kickoff", of all things) counting even with no drives at all.
 */
export type DefenseTouchdownVerdict = "counted" | "not" | "unknown";

export function classifyDefenseOrSpecialTeamsTouchdown(
  play: EspnScoringPlay,
  drives: EspnDrive[] = [],
): DefenseTouchdownVerdict {
  if (play.scoringType?.name !== undefined && play.scoringType.name.toLowerCase() !== "touchdown") return "not";
  const type = (play.type?.text ?? "").trim().toLowerCase();
  if (OFFENSIVE_SCORE_TYPE.test(type)) return "not";
  const text = (play.text ?? "").toLowerCase();
  if (NOT_A_TOUCHDOWN.test(text) || NOT_A_TOUCHDOWN.test(type)) return "not";
  // An explicit return or blocked kick is unambiguous on the text alone.
  if (DEFENSE_RETURN_TEXT.test(text)) return "counted";
  // A bare end-zone recovery is only the D/ST's if the other team had the ball.
  if (ENDZONE_RECOVERY_TEXT.test(text)) {
    const ownDrive = scoredOnOwnOffensiveDrive(play, drives);
    if (ownDrive === undefined) return "unknown";
    return ownDrive ? "not" : "counted";
  }
  return "not";
}

/**
 * A scoring play the defense or special teams produced, worth +6 to the D/ST.
 *
 * Treats "unknown" as not a touchdown, which is right for a per-play question
 * but NOT for building a game's counts -- see
 * parseEspnDefenseSpecialTeamsTouchdowns, which handles it separately.
 */
export function isDefenseOrSpecialTeamsTouchdown(play: EspnScoringPlay, drives: EspnDrive[] = []): boolean {
  return classifyDefenseOrSpecialTeamsTouchdown(play, drives) === "counted";
}

/**
 * Sets a defense line's D/ST touchdown total from ESPN's count. `espnTotal` of
 * undefined means ESPN had nothing for this game, so the provider line is left
 * exactly as it was. Always overwrites rather than adds, so re-running it on
 * every poll over a line kept from an earlier poll cannot accumulate.
 */
export function applyEspnDefenseTouchdowns(
  existingDefense: Record<string, unknown>,
  espnTotal: number | undefined,
): Record<string, unknown> {
  if (espnTotal === undefined) return existingDefense;
  return { ...existingDefense, defensiveOrSpecialTeamsTds: espnTotal };
}
