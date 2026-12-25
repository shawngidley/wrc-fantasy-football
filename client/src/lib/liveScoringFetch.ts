import { mapWithConcurrency } from "./mapWithConcurrency";
import { parseEspnDefenseSpecialTeamsTouchdowns } from "@shared/espnReturnTouchdowns";
import { parseEspnKickerEvents, type KickerPlayEvent } from "@/lib/espnKickerEvents";

/**
 * The fetching half of Live Scoring's first load, pulled out of useNFLLiveScores
 * so it can be tested without rendering the hook: the requests, their
 * concurrency and their error handling, with none of the React state.
 *
 * Why it runs more than one request at a time: a first load covers every game
 * of the week that has kicked off -- up to sixteen -- and every one of them used
 * to be awaited one after another, ESPN's summaries first and then Tank01's box
 * scores, so a fully played week meant 37 round trips strictly in series before
 * anything appeared.
 */
export const LIVE_SCORING_CONCURRENCY = 4;

/** Enough of fetch's shape to fake in a test; the real fetch satisfies it. */
export type FetchLike = (url: string) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

export type ActiveGame = { gameDate: string; home: string; away: string };

type ScoreboardPayload = {
  events?: Array<{
    id?: string;
    competitions?: Array<{ competitors?: Array<{ homeAway?: string; team?: { abbreviation?: string } }> }>;
  }>;
};

export type EspnGameExtras = {
  events: KickerPlayEvent[];
  defenseTouchdowns: Record<string, number>;
};

export type EspnExtrasDeps = {
  fetchFn: FetchLike;
  /** The hook's own abbreviation normalizer, injected rather than duplicated. */
  normalizeAbv: (abv: string) => string;
  concurrency?: number;
};

/**
 * Kicker plays and D/ST touchdown counts for every active game, from ESPN.
 *
 * One scoreboard request per distinct date (that is where a game's ESPN event id
 * comes from), then the games on that date in parallel. The summaries are the
 * bulk of the requests, so they are what the cap is for.
 *
 * Every game's own failure is caught around that game alone. It used to be
 * caught around the whole date, so a summary that timed out -- eight seconds,
 * since the ESPN proxy has no cache and aborts at eight -- skipped every
 * remaining game on that date as well, silently losing their kicker chips and
 * D/ST overrides.
 *
 * Results are merged in input order, never completion order, so a batch of four
 * produces exactly what one at a time produces.
 */
export async function collectEspnGameExtras(
  activeGames: readonly ActiveGame[],
  deps: EspnExtrasDeps,
): Promise<EspnGameExtras> {
  const { fetchFn, normalizeAbv, concurrency = LIVE_SCORING_CONCURRENCY } = deps;
  const events: KickerPlayEvent[] = [];
  const defenseTouchdowns: Record<string, number> = {};
  const seen = new Set<string>();
  const dates = Array.from(new Set(activeGames.map(game => game.gameDate)));

  for (const date of dates) {
    let payload: ScoreboardPayload;
    try {
      const scoreboard = await fetchFn(`/api/espn/scoreboard?dates=${date}`);
      if (!scoreboard.ok) continue;
      payload = (await scoreboard.json()) as ScoreboardPayload;
    } catch (error) {
      console.warn(`Failed to retrieve the ESPN scoreboard for ${date}`, error);
      continue;
    }

    const gamesOnDate = activeGames.filter(candidate => candidate.gameDate === date);
    const fetched = await mapWithConcurrency(gamesOnDate, concurrency, async game => {
      try {
        const event = payload.events?.find(candidate => {
          const competitors = candidate.competitions?.[0]?.competitors ?? [];
          const home = competitors.find(item => item.homeAway === "home")?.team?.abbreviation;
          const away = competitors.find(item => item.homeAway === "away")?.team?.abbreviation;
          return normalizeAbv(home ?? "") === game.home && normalizeAbv(away ?? "") === game.away;
        });
        if (!event?.id) return null;
        const summary = await fetchFn(`/api/espn/summary?event=${event.id}`);
        if (!summary.ok) return null;
        return { game, eventId: event.id, summaryJson: await summary.json() };
      } catch (error) {
        console.warn(`Failed to retrieve ESPN play-by-play for ${game.away} at ${game.home}`, error);
        return null;
      }
    });

    for (const result of fetched) {
      if (!result) continue;
      const { game, eventId, summaryJson } = result;
      const espnCounts = parseEspnDefenseSpecialTeamsTouchdowns(summaryJson);
      if (espnCounts !== null) {
        // ESPN answered, so its count is authoritative for BOTH teams in this
        // game. A team with no D/ST touchdown has no entry in the parsed map,
        // so seed both with 0 first -- otherwise an absent entry reads as
        // "ESPN said nothing" and leaves Tank01's number.
        defenseTouchdowns[game.home] = 0;
        defenseTouchdowns[game.away] = 0;
        espnCounts.forEach((count, espnTeam) => {
          defenseTouchdowns[normalizeAbv(espnTeam)] = count;
        });
      }
      for (const play of parseEspnKickerEvents(summaryJson)) {
        // Scoped by game: a play from one game is never the same play as one
        // from another, and the parser's text-count fallback key is only unique
        // within a single payload.
        const key = `${eventId}|${play.playKey ?? `${play.playerName}|${play.type}|${play.outcome}|${play.yards}|${play.text}`}`;
        if (!seen.has(key)) { seen.add(key); events.push({ ...play, playKey: key }); }
      }
    }
  }
  return { events, defenseTouchdowns };
}

export type BoxScoreBody = { gameId: string; body: Record<string, unknown> };

/**
 * Each game's Tank01 box score body, in the order the game ids were given, with
 * a null where a game could not be fetched. One game's failure is its own: that
 * was already true serially and stays true in parallel.
 */
export async function fetchBoxScoreBodies(
  gameIds: readonly string[],
  buildUrl: (gameId: string) => string,
  deps: { fetchFn: FetchLike; concurrency?: number },
): Promise<Array<BoxScoreBody | null>> {
  const { fetchFn, concurrency = LIVE_SCORING_CONCURRENCY } = deps;
  return mapWithConcurrency(gameIds, concurrency, async gameId => {
    try {
      const res = await fetchFn(buildUrl(gameId));
      if (!res.ok) return null;
      const data = (await res.json()) as { body?: Record<string, unknown> } | null;
      return { gameId, body: data?.body ?? {} };
    } catch (err) {
      console.warn(`Failed to fetch box score for game ${gameId}:`, err);
      return null;
    }
  });
}
