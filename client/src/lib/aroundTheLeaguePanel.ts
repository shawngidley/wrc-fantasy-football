import { PLAYOFF_TBD } from "./scheduleData2026";

/**
 * Whether the Standings page shows its "Around the League" panel of the week's
 * other games.
 *
 * The viewer always sees it when they have a game of their own, exactly as
 * before. The case this exists for is the viewer with NO game: a team knocked
 * out of the playoffs, or one on a bye. Their own matchup card is skipped, and
 * until now the whole widget was skipped with it, so from the divisional round
 * on, eight of twelve owners saw nothing at all on Standings.
 *
 * They get the panel only once there are real games to show. A playoff week
 * whose bracket has not been built yet still carries SCHEDULE_2026's "TBD"
 * placeholders, and a panel of "TBD vs TBD" is worse than no panel.
 */
export function shouldShowAroundTheLeague(
  otherGames: ReadonlyArray<readonly [string, string]>,
  hasOwnGame: boolean,
): boolean {
  if (otherGames.length === 0) return false;
  if (hasOwnGame) return true;
  return otherGames.some(m => m[0] !== PLAYOFF_TBD || m[1] !== PLAYOFF_TBD);
}
