/**
 * Rivalry games not chosen by an owner are assigned automatically to the last
 * week of the regular season. Each owner gets one rivalry game a season; an
 * owner who has not declared one by then plays it in their week 14 matchup.
 */
export const AUTO_RIVALRY_WEEK = 14;

export type AutoRivalryRow = { team_id: string; opponent_team_id: string };

/**
 * The rivalry_games rows to add: one per team that has no rivalry game yet,
 * against that team's opponent in the given week. A matchup where both owners
 * still have none produces two rows, which the finalizer pays as ONE game at
 * double stake. A team that already declared one earlier is left alone, even
 * when its week 14 opponent has not (the opponent gets a row, the declarer does
 * not get a second game).
 */
export function planAutoRivalryGames(
  matchups: ReadonlyArray<readonly [string, string]>,
  teamIdByOwner: ReadonlyMap<string, string>,
  teamIdsWithRivalry: ReadonlySet<string>,
): AutoRivalryRow[] {
  const rows: AutoRivalryRow[] = [];
  for (const [homeOwner, awayOwner] of matchups) {
    const homeId = teamIdByOwner.get(homeOwner);
    const awayId = teamIdByOwner.get(awayOwner);
    if (!homeId || !awayId) continue;
    if (!teamIdsWithRivalry.has(homeId)) rows.push({ team_id: homeId, opponent_team_id: awayId });
    if (!teamIdsWithRivalry.has(awayId)) rows.push({ team_id: awayId, opponent_team_id: homeId });
  }
  return rows;
}

export const RIVALRY_GAME_PRIZE = 30;

/**
 * What the winner of a matchup is paid. Each owner's rivalry game is worth $30,
 * so a matchup that is a rivalry game for only one of the two owners pays $30,
 * and one that is a rivalry game for BOTH owners (both picked it, or both were
 * assigned it) pays double. Counted by distinct team, so a stray duplicate row
 * for one team never pays twice. Zero when nobody has one.
 */
export function rivalryPayoutForMatchup(rowTeamIds: ReadonlyArray<string>): number {
  return new Set(rowTeamIds).size * RIVALRY_GAME_PRIZE;
}
