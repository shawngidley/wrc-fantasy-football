/**
 * useNFLLiveScores — polls Tank01 getNFLBoxScore for live fantasy points
 * during active game windows.
 *
 * Returns a map of playerName (lowercase) → live WRC fantasy points,
 * and dst:TEAM → live WRC fantasy points for DST.
 *
 * Polling strategy:
 *  - Only polls when at least one game is currently in progress
 *  - Polls every 60 seconds during active windows
 *  - Stops polling when all games are final
 *  - Uses sessionStorage to cache final scores
 */
import { useState, useEffect, useRef, useCallback } from "react";
import { type NFLMatchupMap } from "@/hooks/useNFLMatchups";
import { calculateWrcKickerPoints, getKickerEventsForPlayer, mergeKickerEvents, parseEspnKickerEvents, type KickerPlayEvent } from "@/lib/espnKickerEvents";
import { applyEspnDefenseTouchdowns, parseEspnDefenseSpecialTeamsTouchdowns } from "@shared/espnReturnTouchdowns";
import { calcFantasyPoints, type Tank01Stats } from "@/lib/scoringEngine";
import { normalizePlayerName } from "@shared/playerNameMatch";
import { parseEasternKickoffToUTC } from "@shared/nflKickoffTime";

const TANK01_BASE_URL = "/api/tank01";
const POLL_INTERVAL_MS = 60_000; // 60s -- a once-a-minute scoreboard (like ESPN/Yahoo); halves game-day box-score calls vs the old 30s, the dominant Tank01 cost

/** Map of lowercase player name → live WRC fantasy points */
export type LiveScoreMap = Record<string, number>;
/** Map of lowercase player name (or dst:TEAM) → raw Tank01 stats, for
 * building the per-player stat-chip display alongside their points. */
export type LiveStatsMap = Record<string, Tank01Stats>;
export type KickerEventMap = KickerPlayEvent[];

interface UseNFLLiveScoresResult {
  liveScores: LiveScoreMap;
  liveStats: LiveStatsMap;
  isPolling: boolean;
  lastUpdated: Date | null;
  kickerEvents: KickerEventMap;
}

// ── Abbreviation normalizer ────────────────────────────────────────────────────
function normalizeAbv(abv: string): string {
  const map: Record<string, string> = {
    kan: "kc", kc: "kc",
    tam: "tb", tb: "tb",
    arz: "ari", ari: "ari",
    jax: "jac", jac: "jac",
    was: "wsh", wsh: "wsh",
  };
  const lo = abv.toLowerCase();
  return (map[lo] ?? lo).toUpperCase();
}

function calcWRCLive(stats: Record<string, unknown>, pos: string): number {
  return calcFantasyPoints(stats as Tank01Stats, pos);
}

function calcDSTLive(d: Record<string, string>): number {
  return calcFantasyPoints({ Defense: d }, "DST");
}

/**
 * Tank01's sacksAndYardsLost is framed from the OFFENSE's side -- it's
 * how many times THIS team's own offense was sacked, not how many sacks
 * this team's defense made. Confirmed against the actual box score: a
 * game where New England's own teamStats entry showed sacksAndYardsLost
 * "3-10", but New England's defense genuinely had only 2 sacks (Seattle's
 * offense was sacked 2 times) -- the "3" belonged to Seattle's defense
 * sacking New England's offense. So a team's own defensive sack credit
 * comes from the OPPONENT's teamStats entry, not this team's own -- all
 * other defensive categories (interceptions, fumbles recovered,
 * defensive TDs, safeties) are already correctly framed from this team's
 * own defensive perspective and don't need this swap.
 */
/**
 * Tank01's team-level fumblesLost (like sacksAndYardsLost above) is
 * framed from the OFFENSE's side -- it's how many times THIS team's own
 * offense lost a fumble, not how many fumbles this team's defense
 * recovered. Confirmed live: Detroit's DST had no fumblesRecovered
 * field in the raw data at all, only fumblesLost: "1" under Detroit's
 * own entry -- which represented Detroit's own offense losing a
 * fumble, unrelated to Detroit's defense. The actual box score
 * confirmed New Orleans recovered one of their own two fumbles and
 * lost the other to Detroit's defense, so Detroit's defensive fumble
 * credit needed to come from New Orleans's (the opponent's)
 * fumblesLost value, exactly mirroring the sacks attribution below.
 */
export function attributeOffenseFramedDefenseStats(
  homeAway: string,
  d: Record<string, string>,
  teamStats: Record<string, Record<string, string>>,
): Record<string, string> {
  const opponentHomeAway = homeAway === "home" ? "away" : "home";
  const opponentStats = teamStats[opponentHomeAway];
  const { sacksAndYardsLost: _ownSacks, sacks: _ownSacksAlt, fumblesLost: _ownFumblesLost, ...dWithoutOwnStats } = d;
  return {
    ...dWithoutOwnStats,
    ...(opponentStats?.sacksAndYardsLost !== undefined ? { sacksAndYardsLost: opponentStats.sacksAndYardsLost } : {}),
    ...(opponentStats?.sacks !== undefined ? { sacks: opponentStats.sacks } : {}),
    ...(opponentStats?.fumblesLost !== undefined ? { fumblesRecovered: opponentStats.fumblesLost } : {}),
  };
}

/**
 * Returns true if the current time is within the game's fetchable window:
 * from kickoff through the rest of that WRC week (roughly 6 days). This
 * governs whether a game is included in the box-score fetch list at all --
 * NOT just whether it's still actively being played.
 *
 * Deliberately generous rather than cutting off shortly after a typical
 * game's expected duration: liveScores/liveStats are purely in-memory
 * state (useState, no persistence), so a game excluded from this window
 * is permanently unreachable until the page fully reloads with it back in
 * range. A narrower cutoff (this used to be kickoff + 4h) meant that once
 * a completed game passed that mark, any fresh page load -- checking the
 * score again later that night, the next day, or later in the week --
 * would never fetch its data at all and would show 0 forever, even
 * though the final stats were fully available from Tank01 the whole
 * time. The actual cost of the wider window is bounded and modest: a few
 * dozen already-final games get harmlessly re-fetched each poll for the
 * rest of the week rather than none.
 */
export function isGameActive(gameDate: string, gameTime: string): boolean {
  if (!gameDate || !gameTime) return false;
  // Real Eastern offset for that date (EDT before Nov 1, EST after); see shared/nflKickoffTime.ts.
  const kickoffUTC = parseEasternKickoffToUTC(gameDate, gameTime);
  if (!kickoffUTC) return false;
  const windowEndUTC = new Date(kickoffUTC.getTime() + 10 * 24 * 60 * 60 * 1000); // +10 days
  const now = Date.now();
  return now >= kickoffUTC.getTime() && now <= windowEndUTC.getTime();
}

/**
 * Narrower than isGameActive -- used specifically to decide whether the
 * recurring 30-second poll should keep re-scheduling itself, as opposed
 * to isGameActive's much wider 10-day window (which decides which games
 * are eligible to be fetched AT ALL, including on a fresh page load well
 * after a game has finished, so its final stats still populate).
 *
 * Without this distinction, the scheduling loop below -- which stops
 * polling once getActiveGameIds() returns empty -- never actually
 * stopped for the entire 10-day window once any game kicked off, since
 * isGameActive alone stayed true that whole time. That meant every open
 * Live Scoring tab kept re-fetching Tank01's box score every 30 seconds,
 * continuously, for days after a game had already finished -- confirmed
 * as the direct cause of the Tank01 quota being exhausted after just
 * one game.
 *
 * Roughly covers a game's actual duration plus overtime buffer; once no
 * game is within this narrower window, the poll stops rescheduling
 * itself (after one final fetch to still capture each game's last
 * update), while isGameActive's wider window keeps those same games
 * fetchable on any later page load for the rest of the week.
 */
function isLikelyStillInProgress(gameDate: string, gameTime: string): boolean {
  if (!gameDate || !gameTime) return false;
  const kickoffUTC2 = parseEasternKickoffToUTC(gameDate, gameTime);
  if (!kickoffUTC2) return false;
  const likelyEndUTC = new Date(kickoffUTC2.getTime() + 4.5 * 60 * 60 * 1000); // +4.5h
  const now2 = Date.now();
  return now2 >= kickoffUTC2.getTime() && now2 <= likelyEndUTC.getTime();
}

export function useNFLLiveScores(
  week: number,
  season: number,
  matchupMap: NFLMatchupMap
): UseNFLLiveScoresResult {
  const [liveScores, setLiveScores] = useState<LiveScoreMap>({});
  const [liveStats, setLiveStats] = useState<LiveStatsMap>({});
  const [isPolling, setIsPolling] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [kickerEvents, setKickerEvents] = useState<KickerEventMap>([]);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  // Once polling has genuinely stopped for a given week (no game likely
  // still in progress), this guarantees it stays stopped for that week
  // regardless of how many times the effect below re-runs -- observed
  // live: something is causing this effect to re-run roughly every 5
  // minutes well after a game had finished, and each re-run's
  // unconditional "initial fetch" was still hitting Tank01 for every
  // game in the wide 10-day window every time, even though the recurring
  // 30s timer itself correctly stopped in between. This ref persists
  // across those re-runs (useRef survives effect cleanup/re-setup within
  // the same component instance) and is checked before any fetch at all.
  const stoppedForWeekRef = useRef<number | null>(null);
  // The full 10-day box-score fetch (which populates already-final games)
  // runs only once per week; after that, effect re-runs and recurring
  // polls fetch only the in-progress games. Persists across effect
  // re-setups like stoppedForWeekRef.
  const initialFetchDoneForWeekRef = useRef<number | null>(null);
  const prevWeekRef = useRef<number | null>(null);
  // Always reflects the most current week, updated synchronously
  // whenever it changes -- used below to detect and discard a
  // still-in-flight fetch that was started for a week the user has
  // since switched away from (a plain state/closure check can't catch
  // this, since the fetch's own week value is fixed in its closure from
  // whenever it started).
  const currentWeekRef = useRef(week);

  // Get list of gameIds that are currently active
  const getActiveGameIds = useCallback((): string[] => {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const m of Object.values(matchupMap)) {
      if (m.gameId && !seen.has(m.gameId) && isGameActive(m.gameDate, m.gameTime)) {
        ids.push(m.gameId);
        seen.add(m.gameId);
      }
    }
    return ids;
  }, [matchupMap]);

  const getActiveGames = useCallback(() => {
    const games = new Map<string, { gameId: string; gameDate: string; home: string; away: string }>();
    for (const [team, matchup] of Object.entries(matchupMap)) {
      if (!matchup.gameId || !isGameActive(matchup.gameDate, matchup.gameTime)) continue;
      const home = matchup.isHome ? team : matchup.opponent;
      const away = matchup.isHome ? matchup.opponent : team;
      games.set(matchup.gameId, { gameId: matchup.gameId, gameDate: matchup.gameDate, home: normalizeAbv(home), away: normalizeAbv(away) });
    }
    return Array.from(games.values());
  }, [matchupMap]);

  // Used by the scheduling loop below to decide whether to keep
  // rescheduling the recurring poll -- deliberately the narrower
  // isLikelyStillInProgress window, not isGameActive's wide 10-day
  // fetch-eligibility window. See isLikelyStillInProgress's comment for
  // why this distinction is what actually stops runaway polling.
  const hasAnyGameLikelyInProgress = useCallback((): boolean => {
    for (const m of Object.values(matchupMap)) {
      if (m.gameId && isLikelyStillInProgress(m.gameDate, m.gameTime)) return true;
    }
    return false;
  }, [matchupMap]);

  // The games still likely in progress -- the only ones a recurring poll
  // needs to refetch, since final games' box scores no longer change.
  const getInProgressGameIds = useCallback((): string[] => {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const m of Object.values(matchupMap)) {
      if (m.gameId && !seen.has(m.gameId) && isLikelyStillInProgress(m.gameDate, m.gameTime)) {
        ids.push(m.gameId);
        seen.add(m.gameId);
      }
    }
    return ids;
  }, [matchupMap]);

  /**
   * Both things the live view needs from ESPN, from the one summary fetch per
   * game that was already happening: exact field-goal distances, and the
   * authoritative count of defensive/special-teams touchdowns, which replaces
   * Tank01's unreliable one (see shared/espnReturnTouchdowns).
   */
  const fetchEspnGameExtras = useCallback(async (activeGames: Array<{ gameDate: string; home: string; away: string }>) => {
    const events: KickerPlayEvent[] = [];
    const defenseTouchdowns: Record<string, number> = {};
    const seen = new Set<string>();
    const dates = Array.from(new Set(activeGames.map(game => game.gameDate)));
    for (const date of dates) {
      try {
        const scoreboard = await fetch(`/api/espn/scoreboard?dates=${date}`);
        if (!scoreboard.ok) continue;
        const payload = await scoreboard.json() as { events?: Array<{ id?: string; competitions?: Array<{ competitors?: Array<{ homeAway?: string; team?: { abbreviation?: string } }> }> }> };
        for (const game of activeGames.filter(candidate => candidate.gameDate === date)) {
          const event = payload.events?.find(candidate => {
            const competitors = candidate.competitions?.[0]?.competitors ?? [];
            const home = competitors.find(item => item.homeAway === "home")?.team?.abbreviation;
            const away = competitors.find(item => item.homeAway === "away")?.team?.abbreviation;
            return normalizeAbv(home ?? "") === game.home && normalizeAbv(away ?? "") === game.away;
          });
          if (!event?.id) continue;
          const summary = await fetch(`/api/espn/summary?event=${event.id}`);
          if (!summary.ok) continue;
          const summaryJson = await summary.json();
          const espnCounts = parseEspnDefenseSpecialTeamsTouchdowns(summaryJson);
          if (espnCounts !== null) {
            // ESPN answered, so its count is authoritative for BOTH teams in
            // this game. A team with no D/ST touchdown has no entry in the
            // parsed map, so seed both with 0 first -- otherwise an absent
            // entry reads as "ESPN said nothing" and leaves Tank01's number.
            defenseTouchdowns[game.home] = 0;
            defenseTouchdowns[game.away] = 0;
            espnCounts.forEach((count, espnTeam) => {
              defenseTouchdowns[normalizeAbv(espnTeam)] = count;
            });
          }
          for (const play of parseEspnKickerEvents(summaryJson)) {
            // Scoped by game: a play from one game is never the same play as
            // one from another, and the parser's text-count fallback key is
            // only unique within a single payload. Stamped onto the event so
            // that everything downstream -- above all the merge into
            // kickerEvents state -- identifies this kick the same way instead
            // of recomputing a key that can drift out of step with this one.
            const key = `${event.id}|${play.playKey ?? `${play.playerName}|${play.type}|${play.outcome}|${play.yards}|${play.text}`}`;
            if (!seen.has(key)) { seen.add(key); events.push({ ...play, playKey: key }); }
          }
        }
      } catch (error) {
        console.warn("Failed to retrieve ESPN kicker play-by-play", error);
      }
    }
    return { events, defenseTouchdowns };
  }, []);

  const fetchBoxScores = useCallback(async (gameIds: string[]): Promise<boolean> => {
    if (gameIds.length === 0) {
      setIsPolling(false);
      return false;
    }
    // Only the games the caller asked for: the scheduler passes the full
    // 10-day set once on load (to populate finals), then just the games
    // still in progress on every recurring poll -- final games don't
    // change, so refetching all of them every 30s was the bulk of the
    // Tank01 call volume.
    const idSet = new Set(gameIds);
    const activeGameIds = gameIds;
    const activeGames = getActiveGames().filter(g => idSet.has(g.gameId));

    setIsPolling(true);
    // Accumulate only the players/teams fetched in THIS call, then merge
    // them into the latest state functionally below. Never spread a
    // captured liveScores snapshot: this callback is recreated whenever
    // scores change, so a still-running older closure holds a stale (often
    // near-empty) snapshot, and spreading it would wipe finals it predates.
    // Re-fetching every game each poll used to mask this; polling only
    // in-progress games exposed it as scores flipping to just the live game.
    const scoreUpdates: LiveScoreMap = {};
    const statUpdates: LiveStatsMap = {};
    // Tank01's getNFLBoxScore response keys teamStats by the literal
    // strings "home" and "away", not by team abbreviation -- confirmed
    // live via console diagnostics: `{ away: {...}, home: {...} }`, no
    // team code anywhere in that object. Every DST score lookup elsewhere
    // in this file correctly searches for the real team abbreviation
    // (e.g. dst:SEA), so scores stored under the literal keys dst:HOME /
    // dst:AWAY were never found by anything -- meaning DST scoring never
    // actually worked for any team, not just the one team that happened
    // to get noticed first. This lookup maps each game's home/away teamStats
    // entry back to the real team code already known from the schedule.
    const gameTeams = new Map(activeGames.map(g => [g.gameId, { home: g.home, away: g.away }]));

    const { events: espnEvents, defenseTouchdowns: espnDefenseTds } = await fetchEspnGameExtras(activeGames);
    for (const gameId of activeGameIds) {
      try {
        const url = `${TANK01_BASE_URL}/getNFLBoxScore?gameID=${gameId}&fantasyPoints=true&twoPointConversions=2&passYards=.04&passTD=4&passInterceptions=-3&pointsPerReception=1&carries=0&rushYards=.1&rushTD=6&fumbles=-3&receivingYards=.1&receivingTD=6&targets=0&defTD=6&fgMade=0&fgYards=.1&xpMade=1`;
        const res = await fetch(url);
        if (!res.ok) continue;
        const data = await res.json();
        const body = data?.body ?? {};

        // Player stats
        const playerStats = body.playerStats ?? {};
        for (const p of Object.values(playerStats) as Record<string, unknown>[]) {
          const name = (p.longName as string) ?? "";
          const pos  = (p.pos      as string) ?? "";
          if (!name) continue;
          const kickerPlays = pos === "K" ? getKickerEventsForPlayer(espnEvents, name) : [];
          const pts = pos === "K" && kickerPlays.length > 0 ? calculateWrcKickerPoints(kickerPlays, p as Tank01Stats) : calcWRCLive(p, pos);
          const key = normalizePlayerName(name);
          scoreUpdates[key] = pts;
          statUpdates[key] = p as Tank01Stats;
        }

        // Team DST stats
        const teamStats = body.teamStats ?? {};
        const teams = gameTeams.get(gameId);
        for (const [homeAway, d] of Object.entries(teamStats) as [string, Record<string, string>][]) {
          const teamAbv = homeAway === "home" ? teams?.home : homeAway === "away" ? teams?.away : undefined;
          if (!teamAbv) continue;
          const dWithCorrectSacks = attributeOffenseFramedDefenseStats(homeAway, d, teamStats as Record<string, Record<string, string>>);
          // WRC awards a D/ST +6 for a "Defensive/ST Touchdown". ESPN's
          // scoring-play count REPLACES Tank01's, which omits special-teams
          // returns and has been seen to double-count one. `undefined` means
          // ESPN did not answer for this game, and Tank01's number stands --
          // hence no `?? 0`, which would zero the defense on a failed fetch.
          // Replacing rather than adding also makes this idempotent across
          // polls by construction.
          const dWithReturnTds = applyEspnDefenseTouchdowns(
            dWithCorrectSacks as Record<string, unknown>,
            espnDefenseTds[teamAbv],
          );
          const pts = calcDSTLive(dWithReturnTds as Record<string, string>);
          scoreUpdates[`dst:${teamAbv}`] = pts;
          statUpdates[`dst:${teamAbv}`] = { Defense: dWithReturnTds as Record<string, string> };
        }
      } catch (err) {
        console.warn(`Failed to fetch box score for game ${gameId}:`, err);
      }
    }

    if (mountedRef.current && currentWeekRef.current === week) {
      setLiveScores(prev => ({ ...prev, ...scoreUpdates }));
      setLiveStats(prev => ({ ...prev, ...statUpdates }));
      // Merge rather than replace: a recurring poll only fetches
      // in-progress games, so overwriting would wipe the kicker events
      // captured for games that have already gone final.
      setKickerEvents(prev => mergeKickerEvents(prev, espnEvents));
      setLastUpdated(new Date());
      return true;
    }
    return false;
  }, [fetchEspnGameExtras, getActiveGames]);

  // Start/stop polling based on active games
  useEffect(() => {
    mountedRef.current = true;

    // Clear any stale data from a previously-viewed week immediately,
    // before attempting to fetch this week's data. Without this, a
    // future week with no games active yet (so the fetch below never
    // runs at all) would keep showing whatever week was viewed last --
    // confirmed live, switching to Week 2 before any Week 2 game had
    // kicked off still showed Week 1's live scores and stat chips for
    // any player who also appeared in Week 2's lineup. Gated to an
    // actual week change (not just any re-run of this effect, which
    // also depends on matchupMap/season) so a routine matchup refresh
    // during normal polling doesn't cause the live scores to flicker.
    if (prevWeekRef.current !== null && prevWeekRef.current !== week) {
      setLiveScores({});
      setLiveStats({});
      setKickerEvents([]);
    }
    prevWeekRef.current = week;
    currentWeekRef.current = week;

    const schedule = () => {
      if (stoppedForWeekRef.current === week) {
        setIsPolling(false);
        return;
      }
      // Full 10-day set only for the first fetch of this week (populates
      // already-final games on a fresh load); every fetch after that is
      // just the games still in progress. This is the core reduction:
      // final games are fetched once, not re-fetched every 30 seconds.
      const needFullFetch = initialFetchDoneForWeekRef.current !== week;
      const idsToFetch = needFullFetch ? getActiveGameIds() : getInProgressGameIds();
      if (idsToFetch.length === 0) {
        // Nothing to fetch right now -- e.g. matchupMap is still loading on
        // mount, or a future week hasn't kicked off. Do NOT mark the week
        // stopped here: doing so permanently halted polling before
        // matchupMap arrived, so the initial full fetch never ran and every
        // score showed 0.0. An effect re-run (matchupMap load) retries.
        setIsPolling(false);
        return;
      }
      fetchBoxScores(idsToFetch).then(populated => {
        // Only consider the full fetch "done" once it actually populated,
        // so a fetch discarded by a re-render (mountedRef flipped) is
        // retried instead of leaving finals stuck at 0.0.
        if (needFullFetch && populated) initialFetchDoneForWeekRef.current = week;
      }).finally(() => {
        if (mountedRef.current && hasAnyGameLikelyInProgress()) {
          timerRef.current = setTimeout(schedule, POLL_INTERVAL_MS);
        } else {
          // Only give up on the week after the initial full fetch has
          // populated; otherwise there'd be nothing to retry it.
          if (initialFetchDoneForWeekRef.current === week) stoppedForWeekRef.current = week;
          setIsPolling(false);
        }
      });
    };

    // Initial fetch
    schedule();

    return () => {
      mountedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [week, season, matchupMap]);

  return { liveScores, liveStats, isPolling, lastUpdated, kickerEvents };
}

/**
 * Look up a player's live fantasy points.
 * Returns null if no live data is available (game not started or no data yet).
 */
export function getLivePoints(
  liveScores: LiveScoreMap,
  playerName: string,
  pos: string,
  nflTeam: string,
  kickerEvents: KickerEventMap = [],
  liveStats: LiveStatsMap = {},
): number | null {
  if (pos === "DST") {
    const normAbv = normalizeAbv(nflTeam);
    const v = liveScores[`dst:${normAbv}`];
    return v !== undefined ? v : null;
  }
  if (pos === "K") {
    const events = getKickerEventsForPlayer(kickerEvents, playerName);
    const key = normalizePlayerName(playerName);
    const rawStats = liveStats[key];
    const fromEvents = events.length > 0 ? calculateWrcKickerPoints(events, rawStats) : null;
    const fromLiveScores = liveScores[key];
    // Defend against either source being independently stale/incomplete:
    // the ESPN-derived kickerEvents state and the Tank01-derived
    // liveScores value are computed on separate fetch cycles and can
    // disagree, most notably right after a game exits its active polling
    // window with only partial events captured. Take whichever is
    // higher rather than unconditionally preferring the event-based
    // recomputation, since a kicker's true total should never be lower
    // than what either source has already independently confirmed.
    if (fromEvents !== null && fromLiveScores !== undefined) return Math.max(fromEvents, fromLiveScores);
    if (fromEvents !== null) return fromEvents;
    if (fromLiveScores !== undefined) return fromLiveScores;
    return null;
  }
  // Tank01's own position field is empty for player-level box score
  // stats (confirmed live for both T. McBride and D. Goedert: raw
  // pos=""), so the pre-computed liveScores value was always calculated
  // with calcFantasyPoints' teReception check failing regardless of the
  // player's actual position -- silently dropping WRC's 1.5/reception TE
  // bonus for every TE, every time. Re-compute from the raw stats using
  // the caller's correct, roster-known pos instead of trusting that
  // write-time value. This is a no-op for every other position, since
  // teReception is false there regardless of which pos string is used.
  const key = normalizePlayerName(playerName);
  const rawStats = liveStats[key];
  if (rawStats) return calcFantasyPoints(rawStats, pos);
  const v = liveScores[key];
  return v !== undefined ? v : null;
}

/** Look up a player's raw live stats (for building the stat-chip display),
 * following the same DST vs. individual-player lookup as getLivePoints. */
export function getLiveStats(
  liveStats: LiveStatsMap,
  playerName: string,
  pos: string,
  nflTeam: string,
): Tank01Stats | null {
  if (pos === "DST") {
    const normAbv = normalizeAbv(nflTeam);
    return liveStats[`dst:${normAbv}`] ?? null;
  }
  return liveStats[normalizePlayerName(playerName)] ?? null;
}
