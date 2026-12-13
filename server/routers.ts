import { z } from "zod";
import { systemRouter } from "./_core/systemRouter";
import { commissionerProcedure, publicProcedure, router, teamProcedure } from "./_core/trpc";
import {
  getAllCachedFantasyProsNews,
  getFantasyProsInjuries,
  getFantasyProsNews,
  getFantasyProsProjections,
  getFantasyProsRanks,
} from "./fantasypros";
import { attachFantasyProsPlayerNames } from "./fantasyprosNewsNames";
import { archiveFantasyProsNews, getArchivedFantasyProsNews, mergeFantasyProsNews } from "./fantasyprosArchive";
import { getPublicLeagueTeam, listPublicLeagueTeams, verifyLeagueTeamPin } from "./leagueAuth";
import { clearWrcTeamSession, readWrcTeamSession, writeWrcTeamSession } from "./wrcTeamSession";
import { supabaseAdmin } from "./supabaseAdmin";
import { isPlayerRosteredByName, loadPlayerRows, makePlayerId, rosterPlayerForTeam } from "./rosterPlayerForTeam";
import { resolveLineupsForWeek } from "./lineupResolution";
import { getLineupDefaultWeek, getFaabBiddingWeek, SCHEDULE_2026 } from "../client/src/lib/scheduleData2026";
import { ensureAutoRivalryGames } from "./autoRivalryGames";
import { isOwnerCutWindowOpen, OWNER_CUT_WINDOW_CLOSED_MESSAGE } from "../shared/ownerCut";
import { hasWeekKickedOff, hasPlayerTeamGameStarted } from "./nflWeekKickoffCheck";
import { hasClearedWaiverHold } from "../shared/freeAgentCutRestriction";
import { resolveFreeAgentMarket } from "./freeAgentMarket";
import { committedFaab, findSharedDropConflict, type BudgetBid } from "./faabBidValidation";
import { sendSms } from "./twilioSms";
import { isTradeDeadlinePassed, tradeDeadlineError } from "../shared/tradeDeadline";
import { TRADE_ALERT_TEXT, isMissingAlertColumnError, leagueAlertSaveErrorMessage, tradeAlertRecipients, type AlertTeam } from "./tradeAlert";
import { validateProtectionSubmission } from "./protectionRules";
import { releaseUnprotectedPlayers } from "./protectionRelease";
import { isProtectionDeadlinePassed } from "../shared/protectionSchedule";
import { findDraftUniversePlayer } from "../shared/draftPlayerUniverse";
import { normalizePlayerName } from "../shared/playerNameMatch";
import { canScanPositionRows, collectWeeklyRowsForNames, loadSeasonStatRows, loadWeeklyRowsForPosition, matchRowsToRequestedNames } from "./seasonStatsByName";
import { normalizeNFLTeamCode } from "../shared/nflTeamCodes";
import { TRADEABLE_PICK_YEARS, isTradeablePickYear } from "../shared/tradeablePickYears";
import { DRAFT_LOTTERY_OWNERS, isValidDraftLotteryResult } from "../shared/draftLottery";
import { applyDraftLottery } from "../shared/draftLottery";
import { DRAFT_PICKS_2026 } from "../client/src/lib/draftData2026";
import { createTeamMediaSignedUploadUrl, TEAM_MEDIA_BUCKET_NAME } from "./storage";
import { finalizeWeeklyResultsFromTank, weeklyRecordDelta } from "./weeklyResultsFinalize";
import { ensurePlayoffRounds } from "./playoffSetup";
import { REGULAR_SEASON_WEEKS } from "../client/src/lib/playoffPicture";
import { replaceLineupRows } from "./lineupSave";
import { assertLineupMovesAllowed } from "./lineupLockGuard";
import { assertLoginAllowed, assertStrongLeaguePin, clearLoginFailures, getClientIp, recordLoginFailure } from "./leagueLoginSecurity";
import { nanoid } from "nanoid";
import { randomInt } from "node:crypto";
import {
  PASSKEY_CHALLENGE_TTL_MS,
  createPasskeyAuthenticationOptions,
  createPasskeyRegistrationOptions,
  isWrcPasskeyOrigin,
  normalizePasskeyTransports,
  verifyPasskeyAuthentication,
  verifyPasskeyRegistration,
} from "./passkeyAuth";

// Delegates to the shared canonical normalizer (shared/playerNameMatch.ts)
// so a name uploaded without a generational suffix (e.g. "James Cook") still
// matches the same player coming back from a live API with one (e.g.
// "James Cook III") -- see that file's header comment for full context.
const normalizePlayerKey = normalizePlayerName;
const WRC_DRAFT_TIMER_SECONDS = 90;
const WRC_DRAFT_TOTAL_ROUNDS = 18;
const WRC_DRAFT_TOTAL_TEAMS = 12;
const WRC_DRAFT_OWNER_TEAM_IDS: Record<string, string> = {
  "Jonas": "team-jonas", "David R.": "team-davidr", "Jason": "team-jason", "Keith": "team-keith",
  "Dan": "team-dan", "Scott N.": "team-scottn", "Bill": "team-bill", "Jamie": "team-jamie",
  "Scott M.": "team-scottm", "David S.": "team-davids", "Shawn": "team-shawn", "Greg": "team-greg",
};

type PasskeyChallengeType = "registration" | "authentication";

function requireWrcPasskeyOrigin(origin: unknown) {
  if (!isWrcPasskeyOrigin(origin)) {
    throw new Error("Face ID sign-in is available from wrcfantasyfootball.com only.");
  }
}

async function createPasskeyChallenge(type: PasskeyChallengeType, challenge: string, teamId: string | null) {
  const id = nanoid(32);
  const expiresAt = new Date(Date.now() + PASSKEY_CHALLENGE_TTL_MS).toISOString();
  await supabaseAdmin.from("team_passkey_challenges").delete().lt("expires_at", new Date().toISOString());
  const { error } = await supabaseAdmin.from("team_passkey_challenges").insert({
    id,
    challenge,
    challenge_type: type,
    team_id: teamId,
    expires_at: expiresAt,
  });
  if (error) throw new Error("Unable to start Face ID sign-in. Please try again.");
  return id;
}

async function loadUnusedPasskeyChallenge(id: string, type: PasskeyChallengeType, teamId: string | null) {
  let query = supabaseAdmin
    .from("team_passkey_challenges")
    .select("id, challenge, expires_at, used_at, team_id")
    .eq("id", id)
    .eq("challenge_type", type)
    .is("used_at", null);
  query = teamId ? query.eq("team_id", teamId) : query.is("team_id", null);
  const { data, error } = await query.maybeSingle();
  if (error || !data || new Date(data.expires_at).getTime() < Date.now()) {
    throw new Error("This Face ID request expired. Please try again.");
  }
  return data;
}

async function consumePasskeyChallenge(id: string) {
  const { data, error } = await supabaseAdmin
    .from("team_passkey_challenges")
    .update({ used_at: new Date().toISOString() })
    .eq("id", id)
    .is("used_at", null)
    .select("id");
  if (error || !data?.length) throw new Error("This Face ID request has already been used. Please try again.");
}

const WRC_TEAM_ID_TO_OWNER: Record<string, string> = Object.fromEntries(
  Object.entries(WRC_DRAFT_OWNER_TEAM_IDS).map(([owner, teamId]) => [teamId, owner]),
);

// players.id has no auto-generated default in this schema -- existing rows
// use a custom convention (team slug + player-name slug, e.g.
// "davids-ja-marr-chase", "bill-malik-nabers"). Inserting a brand-new
// player row (one not already pre-seeded) without an explicit id violates
// the NOT NULL constraint on that column. This generates an id matching
// the same convention for any newly-drafted player who isn't already in
// the table.

function getMediaRules(kind: "logo" | "theme") {
  return kind === "logo"
    ? { allowed: new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]), maxBytes: 5 * 1024 * 1024, column: "logo_url" as const, folder: "logos" }
    : { allowed: new Set(["audio/mpeg", "audio/mp3", "audio/wav", "audio/ogg", "audio/m4a", "audio/aac", "audio/x-m4a"]), maxBytes: 15 * 1024 * 1024, column: "theme_song_url" as const, folder: "theme-songs" };
}

// Returns a Set of "round-physicalPick" keys for every slot occupied by a
// protected player, keyed the same way draft_state.current_pick and
// draft_picks.pick already are (physical position within the round, 0-11 --
// NOT a fixed column index). Column identity comes from the STATIC
// (pre-lottery) round 1 order -- every team keeps the same column for all
// 18 rounds regardless of lottery outcome -- but a team's column only equals
// its physical pick position on odd rounds; on even rounds the snake means
// column p sits at physical position (TOTAL_TEAMS - 1 - p). Getting this
// backwards would make nextDraftState check the wrong slot (or even the
// wrong team's slot) on every even round.
async function getProtectedDraftSlots(staticRound1Order: string[]): Promise<Set<string>> {
  const { data: protections, error } = await supabaseAdmin.from("protections").select("team_id, forfeited_round");
  if (error) throw new Error("Unable to load protections while advancing the draft.");
  const slots = new Set<string>();
  for (const p of protections ?? []) {
    const owner = WRC_TEAM_ID_TO_OWNER[p.team_id];
    if (!owner || p.forfeited_round == null) continue;
    const columnIndex = staticRound1Order.indexOf(owner);
    if (columnIndex === -1) continue;
    const physicalPick = p.forfeited_round % 2 === 1 ? columnIndex : (WRC_DRAFT_TOTAL_TEAMS - 1 - columnIndex);
    slots.add(`${p.forfeited_round}-${physicalPick}`);
  }
  return slots;
}

function nextDraftState(currentRound: number, currentPick: number, protectedSlots: Set<string> = new Set()) {
  let round = currentRound;
  let pick = currentPick;
  // Advance one slot at a time, skipping any cell a protection already
  // occupies, up to a full draft's worth of slots as a safety bound.
  for (let i = 0; i < WRC_DRAFT_TOTAL_ROUNDS * WRC_DRAFT_TOTAL_TEAMS; i++) {
    const nextPick = pick + 1 >= WRC_DRAFT_TOTAL_TEAMS ? 0 : pick + 1;
    const nextRound = pick + 1 >= WRC_DRAFT_TOTAL_TEAMS ? round + 1 : round;
    if (nextRound > WRC_DRAFT_TOTAL_ROUNDS) {
      return { current_round: round, current_pick: pick, complete: true, paused: false, timer_seconds: WRC_DRAFT_TIMER_SECONDS };
    }
    round = nextRound;
    pick = nextPick;
    if (!protectedSlots.has(`${round}-${pick}`)) {
      return { current_round: round, current_pick: pick, complete: false, paused: false, timer_seconds: WRC_DRAFT_TIMER_SECONDS };
    }
  }
  // Every remaining slot is protected (shouldn't happen) -- treat as complete.
  return { current_round: round, current_pick: pick, complete: true, paused: false, timer_seconds: WRC_DRAFT_TIMER_SECONDS };
}

export async function mapWithConcurrency<T, R>(items: T[], limit: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await mapper(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Sums a player's per-week stat rows (player_weekly_stats) into a
 * single, season-to-date result. Most fields are straightforward sums;
 * passRating is a simple average across weeks with pass attempts
 * (matching how Tank01's own season passRating is typically presented,
 * rather than a weighted recompute from raw completions/attempts/yards/
 * TDs/INTs, which isn't worth the complexity for a display-only stat).
 * ptsPerGame is wrcPts divided by games actually played (gp), not the
 * number of weekly rows -- a bye week or a week the player didn't play
 * still gets a row (with gp=0), which correctly doesn't count toward
 * the games-played denominator. */
export function aggregateWeeklyStatRows(rows: Array<Record<string, unknown>>) {
  const n = (v: unknown) => Number(v ?? 0);
  let gp = 0, passCmp = 0, passAtt = 0, passYds = 0, passTD = 0, passInt = 0, passRatingSum = 0, passRatingWeeks = 0;
  let rushAtt = 0, rushYds = 0, rushTD = 0, receptions = 0, targets = 0, recYds = 0, recTD = 0;
  let fgMade = 0, fgAtt = 0, fgYds = 0, fgMade1To39 = 0, fgMade40To49 = 0, fgMade50To59 = 0, fgMade60Plus = 0, xpMade = 0, xpAtt = 0;
  let sacks = 0, defInt = 0, fumblesRecovered = 0, takeaways = 0, defTD = 0, dstTD = 0, returnTD = 0, safeties = 0, blockKicks = 0, ptsAgainst = 0, fumblesLost = 0, wrcPts = 0;
  for (const row of rows) {
    gp += n(row.gp);
    passCmp += n(row.pass_cmp); passAtt += n(row.pass_att); passYds += n(row.pass_yds); passTD += n(row.pass_td); passInt += n(row.pass_int);
    if (n(row.pass_att) > 0) { passRatingSum += n(row.pass_rating); passRatingWeeks++; }
    rushAtt += n(row.rush_att); rushYds += n(row.rush_yds); rushTD += n(row.rush_td);
    receptions += n(row.receptions); targets += n(row.targets); recYds += n(row.rec_yds); recTD += n(row.rec_td);
    fgMade += n(row.fg_made); fgAtt += n(row.fg_att); fgYds += n(row.fg_yds);
    fgMade1To39 += n(row.fg_made_1_to_39); fgMade40To49 += n(row.fg_made_40_to_49); fgMade50To59 += n(row.fg_made_50_to_59); fgMade60Plus += n(row.fg_made_60_plus);
    xpMade += n(row.xp_made); xpAtt += n(row.xp_att);
    sacks += n(row.sacks); defInt += n(row.def_int); fumblesRecovered += n(row.fumbles_recovered); takeaways += n(row.takeaways);
    defTD += n(row.def_td); dstTD += n(row.dst_td); returnTD += n(row.return_td); safeties += n(row.safeties); blockKicks += n(row.block_kicks);
    ptsAgainst += n(row.pts_against); fumblesLost += n(row.fumbles_lost); wrcPts += n(row.wrc_pts);
  }
  wrcPts = Math.round(wrcPts * 10) / 10;
  return {
    gp, passCmp, passAtt, passYds, passTD, passInt, passRating: passRatingWeeks > 0 ? Math.round((passRatingSum / passRatingWeeks) * 10) / 10 : 0,
    rushAtt, rushYds, rushTD, receptions, targets, recYds, recTD,
    fgMade, fgAtt, fgYds, fgMade1To39, fgMade40To49, fgMade50To59, fgMade60Plus, xpMade, xpAtt,
    sacks, defInt, fumblesRecovered, takeaways, defTD, dstTD, returnTD, safeties, blockKicks,
    ptsAgainst, fumblesLost, wrcPts, ptsPerGame: gp > 0 ? Math.round((wrcPts / gp) * 10) / 10 : 0,
  };
}

/**
 * Groups player_weekly_stats DST rows by normalized NFL team code and sums each
 * team's weeks into one season line.
 *
 * Keying by team rather than by name is the whole point: the same defense is
 * stored under different names in different places (draft pool "KC Chiefs" vs
 * roster "Kansas City Chiefs"), and whichever name it carried in a given week is
 * what that week's row holds -- so a defense that was rostered for some weeks
 * and a free agent for others has its season split across two names, and a
 * lookup by either one sees only part of it. Grouping by team puts those weeks
 * back together.
 *
 * Exactly ONE row per week survives per team. Reuniting the spellings means
 * that if the same week was ever persisted twice under two names -- which is
 * what happened to GB, NE, SF and TB in weeks 1-3 of 2026 -- summing every row
 * for the team counts that week twice, inflating season points and games
 * played (GB showed 144 points over 13 games instead of 124 over 10). Scoring
 * never reads this, so only the Free Agents display was wrong, but the
 * function must not depend on the table being clean. Where a week does have
 * two rows the newest by created_at wins: a later finalization is the more
 * complete one (the older copies of those eight rows had sacks and
 * points-against left at zero).
 */
export function groupDstRowsByTeam(rows: Array<Record<string, unknown>>) {
  const rowsByTeam = new Map<string, Map<string, Record<string, unknown>>>();
  for (const row of rows) {
    const team = normalizeNFLTeamCode(String(row.nfl_team));
    if (!team) continue;
    if (!rowsByTeam.has(team)) rowsByTeam.set(team, new Map());
    const byWeek = rowsByTeam.get(team)!;
    // week is NOT NULL in player_weekly_stats; a row without a usable one is
    // kept under a key of its own rather than silently dropped as a duplicate.
    const week = Number(row.week);
    const key = Number.isFinite(week) ? `w${week}` : `u${byWeek.size}`;
    const existing = byWeek.get(key);
    if (!existing || String(row.created_at ?? "") > String(existing.created_at ?? "")) byWeek.set(key, row);
  }
  const result: Record<string, ReturnType<typeof aggregateWeeklyStatRows>> = {};
  for (const [team, byWeek] of Array.from(rowsByTeam.entries())) {
    result[team] = aggregateWeeklyStatRows(Array.from(byWeek.values()));
  }
  return result;
}

export const appRouter = router({
    // if you need to use socket.io, read and register route in server/_core/index.ts, all api should start with '/api/' so that the gateway can route correctly
  system: systemRouter,

  playerStats: router({
    // Reads a set of players' season-to-date stats from
    // season_stats_current -- precomputed once each morning by
    // /api/scheduled/season-stats-precompute from player_weekly_stats,
    // rather than summed fresh on every request. That precompute job
    // uses this same aggregateWeeklyStatRows function; calling it here
    // on a single already-aggregated row is safe and just reshapes
    // that row's snake_case fields into the camelCase shape the client
    // expects, without re-summing anything.
    seasonStats: publicProcedure
      .input(z.object({ playerNames: z.array(z.string()), season: z.number().int() }))
      .query(async ({ input }) => {
        if (!input.playerNames.length) return {};
        const { data, error } = await supabaseAdmin.from("season_stats_current")
          .select("*").eq("season", input.season).in("player_name", input.playerNames);
        if (error) throw new Error("Unable to load player season stats.");
        const result: Record<string, ReturnType<typeof aggregateWeeklyStatRows>> = {};
        for (const row of data ?? []) result[row.player_name] = aggregateWeeklyStatRows([row]);
        // An exact name match misses a player the page asks for by the pool's
        // spelling ("James Cook III") whose row was stored under the WRC roster
        // name ("James Cook") -- see seasonStatsByName for the full why. Retry
        // those by normalized name.
        const unmatched = input.playerNames.filter(name => !(name in result));
        if (unmatched.length > 0) {
          const rows = await loadSeasonStatRows("season_stats_current", input.season);
          for (const { name, row } of matchRowsToRequestedNames(rows, unmatched)) {
            result[name] = aggregateWeeklyStatRows([row]);
          }
        }
        return result;
      }),
    // Season-to-date stats for every team defense, keyed by normalized NFL team
    // code rather than by name -- see groupDstRowsByTeam for why a name lookup
    // is unreliable for a D/ST (confirmed live: KC's season stats showing blank
    // on Free Agents). At most one row per team per week, so a full 18-week
    // season is ~576 rows, well under the 1000-row select cap.
    dstSeasonStats: publicProcedure
      .input(z.object({ season: z.number().int() }))
      .query(async ({ input }) => {
        const { data, error } = await supabaseAdmin.from("player_weekly_stats")
          .select("*").eq("season", input.season).eq("position", "DST");
        if (error) throw new Error("Unable to load DST season stats.");
        return groupDstRowsByTeam((data ?? []) as Array<Record<string, unknown>>);
      }),
    // Reads a set of players' per-week stat lines for a season from
    // player_weekly_stats, each week's row reshaped into the same camelCase
    // stat shape as seasonStats (via aggregateWeeklyStatRows on that single
    // row). Used by the player card's game log for team defenses, which have
    // no Tank01 per-player game feed to read from. Scoped by player name, so
    // a single D/ST's handful of weekly rows stays well under the 1000-row cap.
    weeklyStats: publicProcedure
      .input(z.object({ playerNames: z.array(z.string()), season: z.number().int(), position: z.string().max(8).optional() }))
      .query(async ({ input }) => {
        if (!input.playerNames.length) return {};
        const { data, error } = await supabaseAdmin.from("player_weekly_stats")
          .select("*").eq("season", input.season).in("player_name", input.playerNames)
          .order("week", { ascending: true });
        if (error) throw new Error("Unable to load player weekly stats.");
        const result: Record<string, Array<{ week: number } & ReturnType<typeof aggregateWeeklyStatRows>>> = {};
        for (const row of data ?? []) {
          const name = String(row.player_name);
          if (!result[name]) result[name] = [];
          result[name].push({ week: Number(row.week), ...aggregateWeeklyStatRows([row]) });
        }
        // A rostered player's weeks are stored under the roster name, which can
        // be spelled differently from the name the page asks with. When the
        // caller says the position, and that position is small enough to scan
        // (see canScanPositionRows), match the misses by normalized name over
        // that position's rows instead of returning nothing.
        const unmatched = input.playerNames.filter(name => !(name in result));
        if (unmatched.length > 0 && canScanPositionRows(input.position)) {
          const rows = await loadWeeklyRowsForPosition(input.season, input.position!);
          for (const [name, matchedRows] of Object.entries(collectWeeklyRowsForNames(rows, unmatched))) {
            result[name] = matchedRows
              .map(row => ({ week: Number(row.week), ...aggregateWeeklyStatRows([row]) }))
              .sort((a, b) => a.week - b.week);
          }
        }
        return result;
      }),
    // Reads a set of players' stats for a completed historical season
    // (2023-2025) from season_stats_historical -- populated once by the
    // manually-triggered /api/scheduled/historical-season-stats-backfill,
    // never refreshed further since these seasons are permanently
    // finished.
    historicalSeasonStats: publicProcedure
      .input(z.object({ playerNames: z.array(z.string()), season: z.number().int() }))
      .query(async ({ input }) => {
        if (!input.playerNames.length) return {};
        const { data, error } = await supabaseAdmin.from("season_stats_historical")
          .select("*").eq("season", input.season).in("player_name", input.playerNames);
        if (error) throw new Error(`Unable to load historical player season stats: ${error.message}`);
        const toStats = (row: Record<string, any>) => aggregateWeeklyStatRows([{ ...row, fg_yds: 0, fg_made_1_to_39: 0, fg_made_40_to_49: 0, fg_made_50_to_59: 0, fg_made_60_plus: 0, dst_td: row.def_td, takeaways: row.def_int + row.fumbles_recovered, return_td: 0, safeties: 0, block_kicks: 0, pts_against: 0 }]);
        const result: Record<string, ReturnType<typeof aggregateWeeklyStatRows>> = {};
        for (const row of data ?? []) result[row.player_name] = toStats(row);
        // Same roster-name vs pool-name mismatch as seasonStats above.
        const unmatched = input.playerNames.filter(name => !(name in result));
        if (unmatched.length > 0) {
          const rows = await loadSeasonStatRows("season_stats_historical", input.season);
          for (const { name, row } of matchRowsToRequestedNames(rows, unmatched)) {
            result[name] = toStats(row as Record<string, any>);
          }
        }
        return result;
      }),
  }),

  league: router({
    teams: publicProcedure.query(() => listPublicLeagueTeams()),
    teamThemeSongs: publicProcedure.query(async () => {
      const { data, error } = await supabaseAdmin.from("teams").select("id, theme_song_url");
      if (error) throw new Error("Unable to load theme songs.");
      return data ?? [];
    }),
    draftLottery: publicProcedure.query(async () => {
      const { data, error } = await supabaseAdmin.from("draft_lottery").select("status, eligible_owners, result_owners, drawn_at, reveal_status, reveal_started_at").eq("id", 1).single();
      if (error || !data) throw new Error("Unable to load the draft lottery.");
      const revealStartedAt = data.reveal_started_at as string | null;
      const revealComplete = data.reveal_status === "running" && revealStartedAt !== null && Date.now() - new Date(revealStartedAt).getTime() >= 6 * 45_000;
      return { status: data.status as "pending" | "drawn", eligibleOwners: data.eligible_owners as string[], resultOwners: data.result_owners as string[] | null, appliedResultOwners: revealComplete ? data.result_owners as string[] : null, drawnAt: data.drawn_at as string | null, revealStatus: data.reveal_status as "pending" | "running", revealStartedAt };
    }),
    // The 2027 draft order is dynamic: seeded by the current standings (worst
    // record picks first, ties broken by fewer points-for), then snaked over 18
    // rounds on the client. Returns the live team order plus the 2027 picks
    // that have actually changed hands, so the grid can mark them.
    draftOrder2027: publicProcedure.query(async () => {
      const [{ data: standings, error: standingsError }, { data: picks, error: picksError }] = await Promise.all([
        supabaseAdmin.from("team_standings").select("team_id, team_name, wins, losses, ties, pts_for"),
        supabaseAdmin.from("traded_picks").select("round, original_team_id, current_owner_team_id").eq("year", 2027),
      ]);
      if (standingsError || !standings) throw new Error("Unable to load standings for the 2027 draft order.");
      if (picksError) throw new Error("Unable to load traded 2027 picks.");
      // team_standings.team_id ("bill") and traded_picks.*_team_id ("team-bill")
      // are two id conventions for the same teams, so the client's override
      // lookup missed every trade. Strip a leading "team-" on BOTH sides so the
      // order and the traded picks share one id space.
      const normId = (id: unknown): string => String(id ?? "").replace(/^team-/, "");
      const order = [...standings]
        .sort((a, b) => (Number(a.wins ?? 0) - Number(b.wins ?? 0)) || (Number(a.pts_for ?? 0) - Number(b.pts_for ?? 0)))
        .map(s => ({
          teamId: normId(s.team_id),
          teamName: (s.team_name as string) ?? normId(s.team_id),
          wins: Number(s.wins ?? 0),
          losses: Number(s.losses ?? 0),
          ties: Number(s.ties ?? 0),
          pointsFor: Number(s.pts_for ?? 0),
        }));
      // Only the picks whose current owner differs from their original owner are
      // overrides worth showing; everything else follows the standings slot.
      const tradedPicks = (picks ?? [])
        .filter(p => p.current_owner_team_id && p.original_team_id && p.current_owner_team_id !== p.original_team_id)
        .map(p => ({ round: Number(p.round), originalTeamId: normId(p.original_team_id), currentOwnerTeamId: normId(p.current_owner_team_id) }));
      return { order, tradedPicks };
    }),
    commissionerRunDraftLottery: commissionerProcedure.mutation(async ({ ctx }) => {
      const [{ data: lottery, error: lotteryError }, { data: draftState, error: draftError }] = await Promise.all([
        supabaseAdmin.from("draft_lottery").select("status").eq("id", 1).single(),
        supabaseAdmin.from("draft_state").select("started").eq("id", 1).single(),
      ]);
      if (lotteryError || !lottery || draftError || !draftState) throw new Error("Unable to start the draft lottery.");
      if (draftState.started) throw new Error("The lottery cannot run after the draft has started.");
      if (lottery.status === "drawn") throw new Error("The draft lottery has already been finalized.");
      const result = [...DRAFT_LOTTERY_OWNERS];
      for (let index = result.length - 1; index > 0; index -= 1) {
        const swapIndex = randomInt(index + 1);
        [result[index], result[swapIndex]] = [result[swapIndex], result[index]];
      }
      if (!isValidDraftLotteryResult(result)) throw new Error("Unable to create a valid lottery result.");
      const { data, error } = await supabaseAdmin.from("draft_lottery").update({ status: "drawn", result_owners: result, drawn_by_team_id: ctx.teamSession.teamId, drawn_at: new Date().toISOString(), reveal_status: "pending", reveal_started_at: null }).eq("id", 1).eq("status", "pending").select("status, eligible_owners, result_owners, drawn_at, reveal_status, reveal_started_at").single();
      if (error || !data) throw new Error("The lottery was already run or could not be saved.");
      return { status: data.status as "drawn", eligibleOwners: data.eligible_owners as string[], resultOwners: data.result_owners as string[], drawnAt: data.drawn_at as string, revealStatus: data.reveal_status as "pending", revealStartedAt: null };
    }),
    commissionerStartDraftLotteryReveal: commissionerProcedure.mutation(async () => {
      const { data, error } = await supabaseAdmin.from("draft_lottery").update({ reveal_status: "running", reveal_started_at: new Date().toISOString() }).eq("id", 1).eq("status", "drawn").eq("reveal_status", "pending").select("reveal_status, reveal_started_at").single();
      if (error || !data) throw new Error("The lottery must be drawn once before the live reveal can start.");
      return { revealStatus: data.reveal_status as "running", revealStartedAt: data.reveal_started_at as string };
    }),
    login: publicProcedure
      .input(z.object({ teamId: z.string().min(1), pin: z.string().min(1).max(12) }))
      .mutation(async ({ input, ctx }) => {
        const ip = getClientIp(ctx.req.headers);
        assertLoginAllowed(input.teamId, ip);
        const team = await verifyLeagueTeamPin(input.teamId, input.pin);
        if (!team) {
          recordLoginFailure(input.teamId, ip);
          throw new Error("Incorrect PIN. Please try again.");
        }
        clearLoginFailures(input.teamId, ip);
        await writeWrcTeamSession(ctx.res, ctx.req, { teamId: team.id, isCommissioner: team.is_commissioner });
        return team;
      }),
    session: publicProcedure.query(async ({ ctx }) => {
      const session = await readWrcTeamSession(ctx.req);
      return session ? getPublicLeagueTeam(session.teamId) : null;
    }),
    passkeys: teamProcedure.query(async ({ ctx }) => {
      const { data, error } = await supabaseAdmin
        .from("team_passkeys")
        .select("credential_id, created_at, last_used_at, device_type, backed_up")
        .eq("team_id", ctx.teamSession.teamId)
        .order("created_at", { ascending: false });
      if (error) throw new Error("Unable to load Face ID settings.");
      return (data ?? []).map(passkey => ({
        credentialId: passkey.credential_id,
        createdAt: passkey.created_at,
        lastUsedAt: passkey.last_used_at,
        deviceType: passkey.device_type,
        backedUp: passkey.backed_up,
      }));
    }),
    startPasskeyRegistration: teamProcedure.mutation(async ({ ctx }) => {
      requireWrcPasskeyOrigin(ctx.req.headers.origin);
      const teamId = ctx.teamSession.teamId;
      const [{ data: team, error: teamError }, { data: passkeys, error: passkeysError }] = await Promise.all([
        supabaseAdmin.from("teams").select("id, name, owner").eq("id", teamId).single(),
        supabaseAdmin.from("team_passkeys").select("credential_id, transports").eq("team_id", teamId),
      ]);
      if (teamError || !team || passkeysError) throw new Error("Unable to start Face ID setup.");
      if (passkeys?.length) throw new Error("Face ID is already set up for this team. Remove it first to use a different device.");
      const options = await createPasskeyRegistrationOptions({
        teamId,
        teamName: team.name,
        ownerName: team.owner,
        existingCredentials: [],
      });
      const challengeId = await createPasskeyChallenge("registration", options.challenge, teamId);
      return { options, challengeId };
    }),
    finishPasskeyRegistration: teamProcedure
      .input(z.object({ challengeId: z.string().min(20).max(128), response: z.unknown() }))
      .mutation(async ({ input, ctx }) => {
        requireWrcPasskeyOrigin(ctx.req.headers.origin);
        const challenge = await loadUnusedPasskeyChallenge(input.challengeId, "registration", ctx.teamSession.teamId);
        await consumePasskeyChallenge(challenge.id);
        const verification = await verifyPasskeyRegistration({
          response: input.response as Parameters<typeof verifyPasskeyRegistration>[0]["response"],
          expectedChallenge: challenge.challenge,
        });
        if (!verification.verified) throw new Error("Face ID setup could not be verified. Please try again.");
        const registration = verification.registrationInfo;
        const { credential } = registration;
        const { error } = await supabaseAdmin.from("team_passkeys").insert({
          credential_id: credential.id,
          team_id: ctx.teamSession.teamId,
          public_key: Buffer.from(credential.publicKey).toString("base64url"),
          counter: credential.counter,
          transports: credential.transports ?? [],
          device_type: registration.credentialDeviceType,
          backed_up: registration.credentialBackedUp,
          updated_at: new Date().toISOString(),
        });
        if (error) throw new Error("This Face ID credential is already registered or could not be saved.");
        return { enrolled: true };
      }),
    passkeyLoginAvailable: publicProcedure
      .input(z.object({ teamId: z.string().min(1).max(128) }))
      .query(async ({ input }) => {
        const { data, error } = await supabaseAdmin
          .from("team_passkeys")
          .select("credential_id")
          .eq("team_id", input.teamId)
          .limit(1);
        if (error) throw new Error("Unable to check Face ID availability.");
        return { available: Boolean(data?.length) };
      }),
    startPasskeyLogin: publicProcedure
      .input(z.object({ teamId: z.string().min(1).max(128) }))
      .mutation(async ({ input, ctx }) => {
      requireWrcPasskeyOrigin(ctx.req.headers.origin);
      const { data: passkeys, error } = await supabaseAdmin
        .from("team_passkeys")
        .select("credential_id, transports")
        .eq("team_id", input.teamId);
      if (error) throw new Error("Unable to start Face ID sign-in.");
      if (!passkeys?.length) throw new Error("Set up Face ID from Settings after signing in with your PIN.");
      const options = await createPasskeyAuthenticationOptions({
        credentials: passkeys.map(passkey => ({
          credentialId: passkey.credential_id,
          transports: normalizePasskeyTransports(passkey.transports),
        })),
      });
      const challengeId = await createPasskeyChallenge("authentication", options.challenge, input.teamId);
      return { options, challengeId };
      }),
    finishPasskeyLogin: publicProcedure
      .input(z.object({ challengeId: z.string().min(20).max(128), response: z.unknown() }))
      .mutation(async ({ input, ctx }) => {
        requireWrcPasskeyOrigin(ctx.req.headers.origin);
        const response = input.response as { id?: string };
        if (!response.id) throw new Error("Face ID sign-in did not return a credential.");
        const { data: passkey, error: passkeyError } = await supabaseAdmin
          .from("team_passkeys")
          .select("credential_id, team_id, public_key, counter, transports")
          .eq("credential_id", response.id)
          .maybeSingle();
        if (passkeyError || !passkey) throw new Error("This Face ID credential is not recognized.");
        const challenge = await loadUnusedPasskeyChallenge(input.challengeId, "authentication", passkey.team_id);
        await consumePasskeyChallenge(challenge.id);
        const verification = await verifyPasskeyAuthentication({
          response: input.response as Parameters<typeof verifyPasskeyAuthentication>[0]["response"],
          expectedChallenge: challenge.challenge,
          passkey: {
            credentialId: passkey.credential_id,
            publicKey: passkey.public_key,
            counter: Number(passkey.counter),
            transports: normalizePasskeyTransports(passkey.transports),
          },
        });
        if (!verification.verified) throw new Error("Face ID sign-in could not be verified. Please try again.");
        const { error: updateError } = await supabaseAdmin
          .from("team_passkeys")
          .update({
            counter: verification.authenticationInfo.newCounter,
            device_type: verification.authenticationInfo.credentialDeviceType,
            backed_up: verification.authenticationInfo.credentialBackedUp,
            last_used_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq("credential_id", passkey.credential_id);
        if (updateError) throw new Error("Face ID sign-in could not be completed. Please try again.");
        const team = await getPublicLeagueTeam(passkey.team_id);
        if (!team) throw new Error("This team is no longer available.");
        await writeWrcTeamSession(ctx.res, ctx.req, { teamId: team.id, isCommissioner: team.is_commissioner });
        return team;
      }),
    removePasskey: teamProcedure
      .input(z.object({ credentialId: z.string().min(1).max(1024) }))
      .mutation(async ({ input, ctx }) => {
        const { data, error } = await supabaseAdmin
          .from("team_passkeys")
          .delete()
          .eq("credential_id", input.credentialId)
          .eq("team_id", ctx.teamSession.teamId)
          .select("credential_id");
        if (error || !data?.length) throw new Error("Face ID credential was not found.");
        return { removed: true, credentialId: input.credentialId };
      }),
    logout: publicProcedure.mutation(({ ctx }) => {
      clearWrcTeamSession(ctx.res, ctx.req);
      return { success: true };
    }),
    lineups: publicProcedure
      .input(z.object({ teamId: z.string().min(1), week: z.number().int().min(1).max(22), season: z.number().int().min(2020).max(2100) }))
      .query(async ({ input }) => {
        // Carry-forward semantics (a saved lineup stays in effect until the
        // owner saves a new one) live in resolveLineupsForWeek, shared with
        // live scoring and weekly finalization so all three agree.
        const rows = await resolveLineupsForWeek(input.week, input.season, input.teamId);
        return rows.map(row => ({ slot: row.slot, player_id: row.player_id, player_name: row.player_name }));
      }),
    lineupsForWeek: publicProcedure
      .input(z.object({ week: z.number().int().min(1).max(22), season: z.number().int().min(2020).max(2100) }))
      .query(({ input }) => resolveLineupsForWeek(input.week, input.season)),
    saveLineup: teamProcedure
      .input(z.object({
        week: z.number().int().min(1).max(22),
        season: z.number().int().min(2020).max(2100),
        rows: z.array(z.object({
          slot: z.string().min(1).max(32),
          player_id: z.string().min(1).max(128),
          player_name: z.string().min(1).max(128),
          is_bench: z.boolean(),
        })).min(1).max(30),
      }))
      .mutation(async ({ input, ctx }) => {
        const teamId = ctx.teamSession.teamId;
        // The commissioner can override kickoff locks (the Lineup page does
        // the same for them -- bypassLocks = isCommissioner); everyone else
        // can't move a player whose game has started.
        if (!ctx.teamSession.isCommissioner) {
          await assertLineupMovesAllowed({ teamId, week: input.week, season: input.season, rows: input.rows });
        }
        await replaceLineupRows(teamId, input.week, input.season, input.rows);
        return { teamId, saved: input.rows.length };
      }),
    commissionerSaveLineup: commissionerProcedure
      .input(z.object({
        teamId: z.string().min(1).max(128),
        week: z.number().int().min(1).max(22),
        season: z.number().int().min(2020).max(2100),
        rows: z.array(z.object({
          slot: z.string().min(1).max(32),
          player_id: z.string().min(1).max(128),
          player_name: z.string().min(1).max(128),
          is_bench: z.boolean(),
        })).min(1).max(30),
      }))
      .mutation(async ({ input }) => {
        // Same as saveLineup above, but for any team the commissioner
        // specifies -- lets the commissioner set lineups on behalf of an
        // owner who's unavailable, rather than being limited to their own
        // team like every other teamProcedure caller.
        await replaceLineupRows(input.teamId, input.week, input.season, input.rows);
        return { teamId: input.teamId, saved: input.rows.length };
      }),
    draftQueue: teamProcedure
      .input(z.object({ season: z.number().int().min(2020).max(2100) }))
      .query(async ({ input, ctx }) => {
        const { data, error } = await supabaseAdmin
          .from("draft_queue")
          .select("id, team_id, player_name, player_pos, player_nfl_team, rank, season")
          .eq("team_id", ctx.teamSession.teamId)
          .eq("season", input.season)
          .order("rank", { ascending: true });
        if (error) throw new Error("Unable to load draft queue");
        return data ?? [];
      }),
    addDraftQueueItem: teamProcedure
      .input(z.object({
        season: z.number().int().min(2020).max(2100),
        playerName: z.string().min(1).max(128),
        playerPos: z.string().min(1).max(8),
        playerNflTeam: z.string().max(8).nullable(),
      }))
      .mutation(async ({ input, ctx }) => {
        const validatedPlayer = input.playerNflTeam
          ? findDraftUniversePlayer({ name: input.playerName, pos: input.playerPos, nflTeam: input.playerNflTeam })
          : null;
        if (!validatedPlayer) {
          throw new Error("Player is not in the validated 2026 WRC draft pool");
        }
        const teamId = ctx.teamSession.teamId;
        const { data: existing, error: existingError } = await supabaseAdmin
          .from("draft_queue")
          .select("id, rank")
          .eq("team_id", teamId)
          .eq("season", input.season)
          .eq("player_name", validatedPlayer.name)
          .maybeSingle();
        if (existingError) throw new Error("Unable to check draft queue");
        if (existing) throw new Error("This player is already in your queue");

        const { data: last, error: lastError } = await supabaseAdmin
          .from("draft_queue")
          .select("rank")
          .eq("team_id", teamId)
          .eq("season", input.season)
          .order("rank", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (lastError) throw new Error("Unable to load draft queue");
        const { data, error } = await supabaseAdmin
          .from("draft_queue")
          .insert({
            team_id: teamId,
            season: input.season,
            player_name: validatedPlayer.name,
            player_pos: validatedPlayer.pos,
            player_nfl_team: validatedPlayer.nflTeam,
            rank: Number(last?.rank ?? 0) + 1,
          })
          .select("id, team_id, player_name, player_pos, player_nfl_team, rank, season")
          .single();
        if (error || !data) throw new Error("Unable to add draft queue player");
        return data;
      }),
    removeDraftQueueItem: teamProcedure
      .input(z.object({ id: z.number().int().positive(), season: z.number().int().min(2020).max(2100) }))
      .mutation(async ({ input, ctx }) => {
        const { data, error } = await supabaseAdmin
          .from("draft_queue")
          .delete()
          .eq("id", input.id)
          .eq("season", input.season)
          .eq("team_id", ctx.teamSession.teamId)
          .select("id");
        if (error || !data?.length) throw new Error("Draft queue item was not found");
        return { id: input.id };
      }),
    reorderDraftQueue: teamProcedure
      .input(z.object({ season: z.number().int().min(2020).max(2100), orderedIds: z.array(z.number().int().positive()).min(1).max(300) }))
      .mutation(async ({ input, ctx }) => {
        const { data: ownedRows, error: ownedError } = await supabaseAdmin
          .from("draft_queue")
          .select("id")
          .eq("team_id", ctx.teamSession.teamId)
          .eq("season", input.season)
          .in("id", input.orderedIds);
        if (ownedError || (ownedRows?.length ?? 0) !== input.orderedIds.length) throw new Error("One or more draft queue items are not owned by your team");
        const results = await Promise.all(input.orderedIds.map((id, index) => supabaseAdmin
          .from("draft_queue")
          .update({ rank: index + 1 })
          .eq("id", id)
          .eq("team_id", ctx.teamSession.teamId)
          .eq("season", input.season)));
        if (results.some(result => result.error)) throw new Error("Unable to reorder draft queue");
        return { saved: input.orderedIds.length };
      }),
    watchlist: teamProcedure.query(async ({ ctx }) => {
      const { data, error } = await supabaseAdmin
        .from("watchlist")
        .select("player_name, pos, nfl_team, added_at")
        .eq("team_id", ctx.teamSession.teamId)
        .order("added_at", { ascending: false });
      if (error) throw new Error("Unable to load watchlist");
      return data ?? [];
    }),
    toggleWatchlistPlayer: teamProcedure
      .input(z.object({
        playerName: z.string().min(1).max(128),
        pos: z.string().min(1).max(8),
        nflTeam: z.string().min(1).max(8),
      }))
      .mutation(async ({ input, ctx }) => {
        const teamId = ctx.teamSession.teamId;
        const { data: existing, error: existingError } = await supabaseAdmin
          .from("watchlist")
          .select("player_name")
          .eq("team_id", teamId)
          .eq("player_name", input.playerName)
          .maybeSingle();
        if (existingError) throw new Error("Unable to check watchlist");

        if (existing) {
          const { data, error } = await supabaseAdmin
            .from("watchlist")
            .delete()
            .eq("team_id", teamId)
            .eq("player_name", input.playerName)
            .select("player_name");
          if (error || !data?.length) throw new Error("Unable to remove player from watchlist");
          return { action: "removed" as const, playerName: input.playerName };
        }

        const addedAt = new Date().toISOString();
        const { data, error } = await supabaseAdmin
          .from("watchlist")
          .insert({
            team_id: teamId,
            player_name: input.playerName,
            pos: input.pos,
            nfl_team: input.nflTeam,
            added_at: addedAt,
          })
          .select("player_name, pos, nfl_team, added_at")
          .single();
        if (error || !data) throw new Error("Unable to add player to watchlist");
        return { action: "added" as const, player: data };
      }),
    freeAgentColumnPreferences: teamProcedure.query(async ({ ctx }) => {
      const { data, error } = await supabaseAdmin
        .from("free_agent_column_preferences")
        .select("visible_columns, updated_at")
        .eq("team_id", ctx.teamSession.teamId)
        .maybeSingle();
      if (error) throw new Error("Unable to load Free Agents column preferences");
      return {
        visibleColumns: Array.isArray(data?.visible_columns)
          ? data.visible_columns.filter((value): value is string => typeof value === "string")
          : null,
        updatedAt: data?.updated_at ?? null,
      };
    }),
    saveFreeAgentColumnPreferences: teamProcedure
      .input(z.object({
        visibleColumns: z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]*$/).max(32)).max(40),
      }))
      .mutation(async ({ input, ctx }) => {
        const visibleColumns = Array.from(new Set(input.visibleColumns));
        const { data, error } = await supabaseAdmin
          .from("free_agent_column_preferences")
          .upsert({
            team_id: ctx.teamSession.teamId,
            visible_columns: visibleColumns,
            updated_at: new Date().toISOString(),
          }, { onConflict: "team_id" })
          .select("visible_columns, updated_at")
          .single();
        if (error || !data) throw new Error("Unable to save Free Agents column preferences");
        return {
          visibleColumns: Array.isArray(data.visible_columns)
            ? data.visible_columns.filter((value): value is string => typeof value === "string")
            : [],
          updatedAt: data.updated_at,
        };
      }),
    freeAgentMarketState: publicProcedure.query(async () => {
      const { state, finalWindow } = await resolveFreeAgentMarket();
      return { state, finalWindow };
    }),
    faabBidRoster: teamProcedure.query(async ({ ctx }) => {
      const teamId = ctx.teamSession.teamId;
      const [{ data: roster, error: rosterError }, { data: team, error: teamError }] = await Promise.all([
        supabaseAdmin
          .from("players")
          .select("id, name, position, nfl_team")
          .eq("team_id", teamId)
          .order("position"),
        supabaseAdmin
          .from("teams")
          .select("faab")
          .eq("id", teamId)
          .single(),
      ]);
      if (rosterError || teamError || !team) throw new Error("Unable to load FAAB bid details");
      return { roster: roster ?? [], faab: Number(team.faab ?? 0) };
    }),
    submitFaabBid: teamProcedure
      .input(z.object({
        playerId: z.string().min(1).max(128),
        playerName: z.string().min(1).max(128),
        playerPos: z.string().min(1).max(8),
        playerNflTeam: z.string().min(1).max(8),
        bidAmount: z.number().int().min(0).max(10_000),
        dropPlayerId: z.string().min(1).max(128).nullable(),
        week: z.number().int().min(1).max(22),
        season: z.number().int().min(2020).max(2100),
        // Conditional (ranked-group) bidding. Omit/null for a standalone bid
        // (behaves exactly as before). "new" mints a fresh group with this
        // bid as rank 1; an existing group id appends this bid to that group.
        // groupMaxWins only applies when starting a "new" group (default 1);
        // adding to an existing group inherits that group's win count.
        groupId: z.union([z.literal("new"), z.string().min(1).max(128)]).nullable().optional(),
        groupMaxWins: z.number().int().min(1).max(18).optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const { state: marketState, finalWindow } = await resolveFreeAgentMarket();
        if (marketState === "season_closed") {
          throw new Error("The waiver wire is closed for the season.");
        }
        if (marketState === "open_waiver") {
          throw new Error(finalWindow
            ? "The last FAAB run is done. Free pickups are open until Thursday night kickoff -- add this player directly instead of bidding, no FAAB cost."
            : "It's the open waiver window (Sunday 9am-1pm ET) -- add this player directly instead of bidding, no FAAB cost.");
        }
        if (marketState === "closed") {
          throw new Error("The free agent market is closed until Tuesday 9am ET.");
        }
        // The week this bid is FOR, computed server-side (not trusted from the
        // client): normally the current week, but from 1pm Sunday through Tue
        // 9am it's next week, since this week's awards have already run. The
        // kickoff lock and the stored row both use it, so a Sunday-afternoon bid
        // checks next week's slate -- which hasn't started -- rather than this
        // week's, which is why every free agent is biddable then.
        const biddingWeek = getFaabBiddingWeek();
        // A specific free agent is locked once their own game in the bidding
        // week has kicked off -- same reasoning as a rostered player locking the
        // moment their game starts, applied to pickups.
        let playerGameStarted: boolean;
        try {
          playerGameStarted = await hasPlayerTeamGameStarted(input.playerNflTeam, biddingWeek, input.season);
        } catch {
          // Fail safe: if this can't be verified, treat the player as
          // locked rather than risking a bid on someone who's already
          // played slipping through.
          playerGameStarted = true;
        }
        if (playerGameStarted) {
          throw new Error(`${input.playerName}'s game has already started this week -- they can't be picked up until next week.`);
        }
        const teamId = ctx.teamSession.teamId;
        const [{ data: team, error: teamError }, { data: roster, error: rosterError }, { data: pendingBids, error: pendingBidsError }, allPlayers] = await Promise.all([
          supabaseAdmin.from("teams").select("name, faab").eq("id", teamId).single(),
          supabaseAdmin.from("players").select("id").eq("team_id", teamId),
          supabaseAdmin.from("faab_bids").select("id, bid_amount, player_name, drop_player_id, group_id, group_rank, group_max_wins").eq("team_id", teamId).eq("status", "pending"),
          loadPlayerRows(),
        ]);
        if (teamError || !team) throw new Error(`Unable to load your team for this bid: ${teamError?.message ?? "team not found"}`);
        if (rosterError) throw new Error(`Unable to load your roster for this bid: ${rosterError.message}`);
        if (pendingBidsError) throw new Error(`Unable to load your other pending bids: ${pendingBidsError.message}`);
        // Match the player the way the award does -- by normalized name,
        // not an exact string. An exact-name lookup let a bid on "Deebo
        // Samuel Sr." through while the rostered row read "Deebo Samuel",
        // and the award then threw at roster-placement time and aborted the
        // whole Sun 9/20, 2026 run. Any normalized-matching row that's on a
        // team means the player isn't a free agent.
        // A bid can be placed the moment a player is cut (as long as the market
        // is open for bidding, checked above). The 48-hour waiver hold is now
        // enforced at AWARD time, not here -- see freeAgentCutRestriction.ts and
        // the award gate in scheduledFaabAward.ts.
        const faab = Number(team.faab ?? 0);
        const pending = pendingBids ?? [];

        // Resolve the conditional group this bid joins, if any. A null/omitted
        // groupId is a standalone bid (group columns stay null, behavior
        // unchanged). "new" mints a group with this bid as rank 1; an existing
        // group id -- which, coming from this team's own pending bids, is
        // implicitly ownership-checked -- appends this bid at the next rank and
        // inherits the group's win count.
        let groupId: string | null = null;
        let groupRank: number | null = null;
        let groupMaxWins: number | null = null;
        if (input.groupId === "new") {
          groupId = nanoid();
          groupRank = 1;
          groupMaxWins = input.groupMaxWins ?? 1;
        } else if (input.groupId) {
          const groupBids = pending.filter(b => b.group_id === input.groupId);
          if (groupBids.length === 0) {
            throw new Error("That bid group no longer exists -- start a new group instead.");
          }
          groupId = input.groupId;
          groupRank = Math.max(0, ...groupBids.map(b => Number(b.group_rank ?? 0))) + 1;
          groupMaxWins = Math.max(1, Number(groupBids[0].group_max_wins ?? 1) || 1);
        }

        // Budget is now group-aware: a group only ever commits its top
        // group_max_wins bid amounts, not every bid in it, so an owner can
        // bid over their balance across a win-one group and only tie up the
        // largest. committedFaab captures that; the check is that the whole
        // projected pending set (existing + this new bid) stays within FAAB.
        const existingCommitted = committedFaab(
          pending.map(b => ({ bidAmount: Number(b.bid_amount ?? 0), groupId: b.group_id ?? null, groupMaxWins: b.group_max_wins ?? null })),
        );
        const projected: BudgetBid[] = [
          ...pending.map(b => ({ bidAmount: Number(b.bid_amount ?? 0), groupId: b.group_id ?? null, groupMaxWins: b.group_max_wins ?? null })),
          { bidAmount: input.bidAmount, groupId, groupMaxWins },
        ];
        const projectedCommitted = committedFaab(projected);
        if (projectedCommitted > faab) {
          const available = faab - existingCommitted;
          throw new Error(
            existingCommitted > 0
              ? `Bid exceeds your available FAAB. You have $${faab} total, but $${existingCommitted} is already committed to other pending bids -- $${available} available.`
              : `Bid exceeds your FAAB balance ($${faab} remaining).`
          );
        }
        if (isPlayerRosteredByName(allPlayers, input.playerName)) throw new Error("This player is already on a WRC roster.");
        if ((roster?.length ?? 0) >= 18 && !input.dropPlayerId) throw new Error("Select a player to drop before bidding with a full roster.");

        let dropPlayer: { id: string; name: string } | null = null;
        if (input.dropPlayerId) {
          const { data, error } = await supabaseAdmin
            .from("players")
            .select("id, name")
            .eq("id", input.dropPlayerId)
            .eq("team_id", teamId)
            .maybeSingle();
          if (error || !data) throw new Error("The selected drop player is not on your roster.");
          dropPlayer = data;
          // One roster spot can only be vacated once, so a drop may back more
          // than one pending bid ONLY when they are all in the same win-one
          // group (at most one wins, so the shared drop is safe -- and is the
          // point of ranking several players behind a single cut). Sharing is
          // otherwise blocked: two winning bids on the same drop once had to be
          // reversed by hand (Sep 17, 2026).
          const conflict = findSharedDropConflict(
            { dropPlayerId: dropPlayer.id, groupId, groupMaxWins },
            pending.map(b => ({ id: b.id, dropPlayerId: b.drop_player_id ?? null, groupId: b.group_id ?? null, groupMaxWins: b.group_max_wins ?? null })),
          );
          if (conflict) {
            const conflictBid = pending.find(b => b.id === conflict.id);
            throw new Error(`${dropPlayer.name.trim()} is already the drop for your pending bid on ${conflictBid?.player_name ?? "another player"}. A drop can be shared only among bids in the same win-one group -- pick a different player to drop, or cancel that bid first.`);
          }
        }

        const { error } = await supabaseAdmin.from("faab_bids").insert({
          team_id: teamId,
          team_name: team.name,
          player_id: input.playerId,
          player_name: input.playerName,
          player_pos: input.playerPos,
          player_nfl_team: input.playerNflTeam,
          bid_amount: input.bidAmount,
          drop_player_id: dropPlayer?.id ?? null,
          drop_player_name: dropPlayer?.name ?? null,
          status: "pending",
          week: biddingWeek,
          season: input.season,
          group_id: groupId,
          group_rank: groupRank,
          group_max_wins: groupMaxWins,
        });
        if (error) throw new Error(`Unable to submit FAAB bid: ${error.message}`);
        return { submitted: true, bidAmount: input.bidAmount, groupId };
      }),
    // An owner's own bids -- unlike commissionerFaabBids (every team's
    // bids, commissioner-only), this is scoped to the calling team only,
    // so any owner can see and manage their own bids without needing
    // commissioner access.
    myFaabBids: teamProcedure
      .input(z.object({ week: z.number().int().min(1).max(22), season: z.number().int().min(2020).max(2100) }))
      .query(async ({ input, ctx }) => {
        const { data, error } = await supabaseAdmin
          .from("faab_bids")
          .select("id, team_id, team_name, player_id, player_name, player_pos, player_nfl_team, bid_amount, drop_player_id, drop_player_name, status, week, season, created_at, group_id, group_rank, group_max_wins")
          .eq("team_id", ctx.teamSession.teamId)
          // This week's bids, plus EVERY still-pending bid whatever week it was
          // placed for. A pending bid is never week-scoped anywhere it actually
          // matters -- the award (scheduledFaabAward) processes all pending bids
          // with no week filter, and so do this bid's own budget, shared-drop
          // and group checks -- and a bid the Sunday award left pending (a
          // player still inside their 48h waiver hold) keeps its original week.
          // Filtering strictly by week would hide such a bid from its owner
          // from 1pm Sunday on, once getFaabBiddingWeek moves to next week:
          // still live, still committing FAAB, but impossible to see or cancel.
          .or(`week.eq.${input.week},status.eq.pending`)
          .eq("season", input.season)
          .order("created_at", { ascending: false });
        if (error) throw new Error("Unable to load your FAAB bids.");
        return data ?? [];
      }),
    cancelFaabBid: teamProcedure
      .input(z.object({ bidId: z.string().min(1).max(128) }))
      .mutation(async ({ input, ctx }) => {
        const teamId = ctx.teamSession.teamId;
        // .eq("team_id", ...) on the update itself, not just a pre-check,
        // is what actually prevents one team from cancelling another
        // team's bid -- a pre-check alone could still race with a
        // concurrent update.
        const { data, error } = await supabaseAdmin
          .from("faab_bids")
          .update({ status: "cancelled" })
          .eq("id", input.bidId)
          .eq("team_id", teamId)
          .eq("status", "pending")
          .select("player_name, group_id")
          .maybeSingle();
        if (error) throw new Error(`Unable to cancel this bid: ${error.message}`);
        if (!data) throw new Error("This bid can't be cancelled -- it may have already been resolved or doesn't belong to your team.");
        // A conditional group needs at least two bids to mean anything. If
        // cancelling left exactly one pending bid in the group, demote it to a
        // standalone bid (clear its group columns); cancelling the last member
        // dissolves the group on its own.
        if (data.group_id) {
          const { data: remaining } = await supabaseAdmin
            .from("faab_bids")
            .select("id")
            .eq("team_id", teamId)
            .eq("group_id", data.group_id)
            .eq("status", "pending");
          if (remaining && remaining.length === 1) {
            await supabaseAdmin
              .from("faab_bids")
              .update({ group_id: null, group_rank: null, group_max_wins: null })
              .eq("id", remaining[0].id)
              .eq("team_id", teamId)
              .eq("status", "pending");
          }
        }
        return { cancelled: true, playerName: data.player_name };
      }),
    updateFaabBidAmount: teamProcedure
      .input(z.object({ bidId: z.string().min(1).max(128), bidAmount: z.number().int().min(0).max(10_000) }))
      .mutation(async ({ input, ctx }) => {
        const teamId = ctx.teamSession.teamId;
        const [{ data: team, error: teamError }, { data: existingBid, error: existingBidError }, { data: otherPendingBids, error: otherPendingBidsError }] = await Promise.all([
          supabaseAdmin.from("teams").select("faab").eq("id", teamId).single(),
          supabaseAdmin.from("faab_bids").select("id, player_name, status, team_id, group_id, group_max_wins").eq("id", input.bidId).maybeSingle(),
          supabaseAdmin.from("faab_bids").select("bid_amount, group_id, group_max_wins").eq("team_id", teamId).eq("status", "pending").neq("id", input.bidId),
        ]);
        if (teamError || !team) throw new Error(`Unable to load your team: ${teamError?.message ?? "team not found"}`);
        if (existingBidError) throw new Error(`Unable to load this bid: ${existingBidError.message}`);
        if (!existingBid || existingBid.team_id !== teamId) throw new Error("This bid doesn't belong to your team.");
        if (existingBid.status !== "pending") throw new Error("This bid has already been resolved and can no longer be changed.");
        if (otherPendingBidsError) throw new Error(`Unable to load your other pending bids: ${otherPendingBidsError.message}`);

        const faab = Number(team.faab ?? 0);
        // Group-aware, mirroring submitFaabBid: this bid's new amount is placed
        // back into its own group so a win-one group is still charged only its
        // largest bid. Compare the whole projected pending set against FAAB.
        const others = (otherPendingBids ?? []).map(b => ({ bidAmount: Number(b.bid_amount ?? 0), groupId: b.group_id ?? null, groupMaxWins: b.group_max_wins ?? null }));
        const existingCommitted = committedFaab(others);
        const projectedCommitted = committedFaab([
          ...others,
          { bidAmount: input.bidAmount, groupId: existingBid.group_id ?? null, groupMaxWins: existingBid.group_max_wins ?? null },
        ]);
        if (projectedCommitted > faab) {
          const available = faab - existingCommitted;
          throw new Error(`You only have $${available} available (${existingCommitted > 0 ? `$${existingCommitted} committed to other pending bids` : "after your FAAB balance"}).`);
        }

        const { error: updateError } = await supabaseAdmin
          .from("faab_bids")
          .update({ bid_amount: input.bidAmount })
          .eq("id", input.bidId)
          .eq("team_id", teamId)
          .eq("status", "pending");
        if (updateError) throw new Error(`Unable to update your bid: ${updateError.message}`);
        return { updated: true, playerName: existingBid.player_name, bidAmount: input.bidAmount };
      }),
    // Rewrite the rank order within one of the caller's own conditional groups.
    // orderedBidIds must be a permutation of exactly that group's pending bids;
    // ranks are rewritten to 1..N in that order (rank 1 = most wanted).
    reorderFaabGroup: teamProcedure
      .input(z.object({
        groupId: z.string().min(1).max(128),
        orderedBidIds: z.array(z.string().min(1).max(128)).min(1).max(50),
      }))
      .mutation(async ({ input, ctx }) => {
        const teamId = ctx.teamSession.teamId;
        const { data: groupBids, error } = await supabaseAdmin
          .from("faab_bids")
          .select("id")
          .eq("team_id", teamId)
          .eq("group_id", input.groupId)
          .eq("status", "pending");
        if (error) throw new Error(`Unable to load your bid group: ${error.message}`);
        const ids = new Set((groupBids ?? []).map(b => b.id));
        if (ids.size === 0) throw new Error("That bid group no longer exists.");
        const orderedUnique = new Set(input.orderedBidIds);
        if (
          input.orderedBidIds.length !== ids.size ||
          orderedUnique.size !== input.orderedBidIds.length ||
          !input.orderedBidIds.every(id => ids.has(id))
        ) {
          throw new Error("The new order must list each of the group's pending bids exactly once.");
        }
        // Each update is scoped by team_id + group_id + pending so an owner can
        // never renumber another team's rows or a resolved bid.
        for (let i = 0; i < input.orderedBidIds.length; i++) {
          const { error: updateError } = await supabaseAdmin
            .from("faab_bids")
            .update({ group_rank: i + 1 })
            .eq("id", input.orderedBidIds[i])
            .eq("team_id", teamId)
            .eq("group_id", input.groupId)
            .eq("status", "pending");
          if (updateError) throw new Error(`Unable to reorder your bids: ${updateError.message}`);
        }
        return { reordered: true, groupId: input.groupId };
      }),
    // Change how many of a group may be won (the "win up to N" control).
    // Re-validates the two rules N affects: the group must fit the budget at
    // its new top-N commitment, and an N>1 group cannot share a drop.
    setFaabGroupMaxWins: teamProcedure
      .input(z.object({
        groupId: z.string().min(1).max(128),
        maxWins: z.number().int().min(1).max(18),
      }))
      .mutation(async ({ input, ctx }) => {
        const teamId = ctx.teamSession.teamId;
        const [{ data: team, error: teamError }, { data: allPending, error: pendingError }] = await Promise.all([
          supabaseAdmin.from("teams").select("faab").eq("id", teamId).single(),
          supabaseAdmin.from("faab_bids").select("id, bid_amount, drop_player_id, group_id, group_max_wins").eq("team_id", teamId).eq("status", "pending"),
        ]);
        if (teamError || !team) throw new Error(`Unable to load your team: ${teamError?.message ?? "team not found"}`);
        if (pendingError) throw new Error(`Unable to load your pending bids: ${pendingError.message}`);
        const pending = allPending ?? [];
        const groupBids = pending.filter(b => b.group_id === input.groupId);
        if (groupBids.length === 0) throw new Error("That bid group no longer exists.");

        // Up to N of an N>1 group win at once, so each needs its own distinct
        // drop -- a drop shared across the group (only ever valid win-one)
        // can't stand once N rises above 1.
        if (input.maxWins > 1) {
          const drops = groupBids.map(b => b.drop_player_id).filter((d): d is string => d != null);
          if (new Set(drops).size !== drops.length) {
            throw new Error("These bids share a drop player, which only works when winning one. Give each bid its own player to drop before allowing multiple wins.");
          }
        }

        const faab = Number(team.faab ?? 0);
        const projectedCommitted = committedFaab(
          pending.map(b => ({
            bidAmount: Number(b.bid_amount ?? 0),
            groupId: b.group_id ?? null,
            groupMaxWins: b.group_id === input.groupId ? input.maxWins : (b.group_max_wins ?? null),
          })),
        );
        if (projectedCommitted > faab) {
          throw new Error(`Allowing ${input.maxWins} wins would commit $${projectedCommitted}, more than your $${faab} FAAB. Lower a bid or the win count first.`);
        }

        const { error: updateError } = await supabaseAdmin
          .from("faab_bids")
          .update({ group_max_wins: input.maxWins })
          .eq("team_id", teamId)
          .eq("group_id", input.groupId)
          .eq("status", "pending");
        if (updateError) throw new Error(`Unable to update the group's win count: ${updateError.message}`);
        return { updated: true, groupId: input.groupId, maxWins: input.maxWins };
      }),
    cutPlayer: teamProcedure
      .input(z.object({ playerId: z.string().min(1).max(128) }))
      .mutation(async ({ input, ctx }) => {
        const teamId = ctx.teamSession.teamId;
        if (!isOwnerCutWindowOpen()) throw new Error(OWNER_CUT_WINDOW_CLOSED_MESSAGE);
        // Scoped to the signed-in team, so this can only ever release a player
        // the caller actually holds -- never another owner's.
        const { data: player, error: playerError } = await supabaseAdmin
          .from("players")
          .select("id, name, position, nfl_team")
          .eq("id", input.playerId)
          .eq("team_id", teamId)
          .maybeSingle();
        if (playerError) throw new Error("Unable to load this player.");
        if (!player) throw new Error("That player is not on your roster.");

        const week = getLineupDefaultWeek();
        let gameStarted: boolean;
        try {
          gameStarted = player.nfl_team ? await hasPlayerTeamGameStarted(player.nfl_team, week, 2026) : false;
        } catch {
          gameStarted = true; // fail safe, same as bids and instant adds
        }
        if (gameStarted) {
          throw new Error(`${player.name}'s game has already started this week -- he can't be cut until next week.`);
        }

        // A pending FAAB bid that names him as the drop would be left pointing
        // at a player the team no longer has.
        const { data: bidsUsingPlayer, error: bidError } = await supabaseAdmin
          .from("faab_bids")
          .select("id, player_name")
          .eq("team_id", teamId)
          .eq("status", "pending")
          .eq("drop_player_id", player.id);
        if (bidError) throw new Error("Unable to check your pending bids.");
        if (bidsUsingPlayer && bidsUsingPlayer.length > 0) {
          throw new Error(`${player.name} is the drop on your pending bid for ${bidsUsingPlayer[0].player_name}. Cancel that bid first.`);
        }

        const { data: team, error: teamError } = await supabaseAdmin.from("teams").select("name").eq("id", teamId).single();
        if (teamError || !team) throw new Error("Unable to validate this cut.");

        const { data: released, error: dropError } = await supabaseAdmin.from("players")
          .update({ team_id: null, acquisition: "FA", draft_round: null, draft_pick: null, dropped_at: new Date().toISOString() })
          .eq("id", player.id)
          .eq("team_id", teamId)
          .select("id");
        if (dropError) throw new Error("Unable to cut this player.");
        if (!released || released.length === 0) throw new Error("That player is no longer on your roster.");

        // Clear his saved lineup slot for this week and any later saved week.
        // Never earlier: a past week's saved lineup is the record a finalized
        // score was built from. Matched by id and by name, since saved lineups
        // carry inconsistent ids. Logged rather than thrown because scoring is
        // already safe without it -- buildEffectiveStarters does not score a
        // saved starter who is no longer on the roster, and backfills the slot.
        const { error: idClearError } = await supabaseAdmin.from("lineups").delete()
          .eq("team_id", teamId).eq("season", 2026).gte("week", week).eq("player_id", player.id);
        const { error: nameClearError } = await supabaseAdmin.from("lineups").delete()
          .eq("team_id", teamId).eq("season", 2026).gte("week", week).eq("player_name", player.name);
        if (idClearError || nameClearError) {
          console.error("[cutPlayer] could not clear lineup slot", idClearError ?? nameClearError);
        }

        // Same row shape the FAAB award writes for its DROP: owner carries the
        // team name and a dropped player's nfl team reads "FA".
        const { error: moveError } = await supabaseAdmin.from("roster_moves").insert({
          move_type: "DROP",
          team_name: team.name,
          owner: team.name,
          player_name: player.name,
          player_pos: player.position ?? "\u2014",
          player_nfl_team: "FA",
          faab_spent: null,
          note: "Cut -- no pickup",
        });
        if (moveError) console.error("[cutPlayer] could not log roster move", moveError);
        return { cut: true, playerName: player.name };
      }),
    instantAddFreeAgent: teamProcedure
      .input(z.object({
        playerName: z.string().min(1).max(128),
        playerPos: z.string().min(1).max(8),
        playerNflTeam: z.string().min(1).max(8),
        dropPlayerId: z.string().min(1).max(128).nullable(),
      }))
      .mutation(async ({ input, ctx }) => {
        const { state: marketState } = await resolveFreeAgentMarket();
        if (marketState === "season_closed") {
          throw new Error("The waiver wire is closed for the season.");
        }
        if (marketState !== "open_waiver") {
          throw new Error("Instant adds are only available during the open waiver window (Sunday 9am-1pm ET, and Thursday before week 15 until kickoff).");
        }
        // Same rule as FAAB bids: once a free agent's own game has kicked
        // off this week, they're locked for the rest of the week.
        let playerGameStarted: boolean;
        try {
          playerGameStarted = await hasPlayerTeamGameStarted(input.playerNflTeam, getLineupDefaultWeek(), 2026);
        } catch {
          playerGameStarted = true; // fail safe, same reasoning as submitFaabBid
        }
        if (playerGameStarted) {
          throw new Error(`${input.playerName}'s game has already started this week -- they can't be picked up until next week.`);
        }
        const teamId = ctx.teamSession.teamId;
        const [{ data: team, error: teamError }, { data: roster, error: rosterError }, { data: existingPlayer, error: existingPlayerError }] = await Promise.all([
          supabaseAdmin.from("teams").select("name").eq("id", teamId).single(),
          supabaseAdmin.from("players").select("id").eq("team_id", teamId),
          supabaseAdmin.from("players").select("id, team_id, dropped_at").eq("name", input.playerName).maybeSingle(),
        ]);
        if (teamError || !team || rosterError || existingPlayerError) throw new Error("Unable to validate this add");
        // The Sunday free pickup can't grab a player still inside the 48-hour
        // waiver hold; they have to go through waivers. (Bids, unlike this free
        // add, can be placed immediately -- the hold applies at award time.)
        if (!hasClearedWaiverHold(existingPlayer?.dropped_at ?? null)) {
          throw new Error(`${input.playerName} was cut in the last 48 hours and can't be added for free yet -- place a FAAB bid instead.`);
        }
        if ((roster?.length ?? 0) >= 18 && !input.dropPlayerId) throw new Error("Select a player to drop before adding with a full roster.");

        let dropPlayer: { id: string; name: string } | null = null;
        if (input.dropPlayerId) {
          const { data, error } = await supabaseAdmin
            .from("players")
            .select("id, name")
            .eq("id", input.dropPlayerId)
            .eq("team_id", teamId)
            .maybeSingle();
          if (error || !data) throw new Error("The selected drop player is not on your roster.");
          dropPlayer = data;
        }

        // First-come-first-served: claim atomically via a conditional
        // write, same pattern already used for claiming draft pick slots
        // -- only succeeds if the player is still actually unrostered at
        // the moment of the write, so two owners racing for the same
        // player can't both succeed.
        if (existingPlayer) {
          if (existingPlayer.team_id) throw new Error("This player was already added by another team.");
          const { data: claimed, error: claimError } = await supabaseAdmin
            .from("players")
            .update({ team_id: teamId, acquisition: "FA", draft_round: null, draft_pick: null })
            .eq("id", existingPlayer.id)
            .is("team_id", null)
            .select("id");
          if (claimError) throw new Error("Unable to add this player");
          if (!claimed || claimed.length === 0) throw new Error("This player was just added by another team. Please pick someone else.");
        } else {
          const { error: insertError } = await supabaseAdmin.from("players").insert({
            id: makePlayerId(teamId, input.playerName),
            team_id: teamId,
            name: input.playerName,
            position: input.playerPos,
            nfl_team: input.playerNflTeam,
            acquisition: "FA",
          });
          // A unique constraint on name (if present) would make a genuine
          // race here fail cleanly with a duplicate-key error rather than
          // creating two rows for the same player -- surfaced as the same
          // "someone else got there first" message either way.
          if (insertError) throw new Error("This player was just added by another team. Please pick someone else.");
        }

        if (dropPlayer) {
          const { error: dropError } = await supabaseAdmin.from("players")
            .update({ team_id: null, acquisition: "FA", draft_round: null, draft_pick: null, dropped_at: new Date().toISOString() })
            .eq("id", dropPlayer.id)
            .eq("team_id", teamId);
          if (dropError) throw new Error("Unable to drop the selected player");
        }

        const moves: { move_type: string; team_name: string; owner: string; player_name: string; player_pos: string; player_nfl_team: string; faab_spent: number | null; note: string }[] = [{
          move_type: "ADD",
          team_name: team.name,
          owner: team.name,
          player_name: input.playerName,
          player_pos: input.playerPos,
          player_nfl_team: input.playerNflTeam,
          faab_spent: 0,
          note: "Open waiver — no cost",
        }];
        if (dropPlayer) moves.push({
          move_type: "DROP",
          team_name: team.name,
          owner: team.name,
          player_name: dropPlayer.name,
          player_pos: "—",
          player_nfl_team: "FA",
          faab_spent: null,
          note: `Dropped to make room for ${input.playerName}`,
        });
        const { error: moveError } = await supabaseAdmin.from("roster_moves").insert(moves);
        if (moveError) throw new Error("Player was added, but transaction history could not be written");

        return { added: true, playerName: input.playerName };
      }),
    allRivalryGames: publicProcedure.query(async () => {
      const season = 2026;
      await ensureAutoRivalryGames(season, getLineupDefaultWeek()).catch(error => console.error("[allRivalryGames] automatic rivalry games failed:", error));
      const { data: rows, error } = await supabaseAdmin
        .from("rivalry_games")
        .select("team_id, opponent_team_id, week, resolved, declared_at")
        .eq("season", season)
        .order("week");
      if (error) throw new Error("Unable to load rivalry games");
      if (!rows || rows.length === 0) return [];

      const teamIds = Array.from(new Set(rows.flatMap(r => [r.team_id, r.opponent_team_id])));
      const { data: teams, error: teamsError } = await supabaseAdmin.from("teams").select("id, name, owner").in("id", teamIds);
      if (teamsError) throw new Error("Unable to load team names for rivalry games");
      const nameById = new Map((teams ?? []).map(t => [t.id, t.name]));

      // Resolved rows need a winner/loser -- pull the matching weekly_results
      // row to determine the outcome for display.
      const weeks = Array.from(new Set(rows.map(r => r.week)));
      const { data: results, error: resultsError } = await supabaseAdmin
        .from("weekly_results")
        .select("week, home_team_id, away_team_id, home_score, away_score")
        .eq("season", season)
        .in("week", weeks);
      if (resultsError) throw new Error("Unable to load weekly results for rivalry games");

      // weekly_results stores team ids without the "team-" prefix
      // ("davids") while rivalry_games stores teams.id ("team-davids").
      // Compare both sides stripped, or no matchup ever matches and every
      // resolved game shows as lost (week 1, 2026: Greg won, page said Lost).
      const bare = (id: string | null | undefined) => (id ?? "").replace(/^team-/, "");
      return rows.map(row => {
        const me = bare(row.team_id);
        const opp = bare(row.opponent_team_id);
        const matchupResult = (results ?? []).find(r =>
          r.week === row.week &&
          ((bare(r.home_team_id) === me && bare(r.away_team_id) === opp) ||
           (bare(r.away_team_id) === me && bare(r.home_team_id) === opp)),
        );
        let outcome: "won" | "lost" | "tie" | null = null;
        if (row.resolved && matchupResult) {
          const iAmHome = bare(matchupResult.home_team_id) === me;
          const myScore = Number(iAmHome ? matchupResult.home_score : matchupResult.away_score);
          const oppScore = Number(iAmHome ? matchupResult.away_score : matchupResult.home_score);
          outcome = myScore > oppScore ? "won" : myScore < oppScore ? "lost" : "tie";
        }
        return {
          teamId: row.team_id,
          opponentTeamId: row.opponent_team_id,
          teamName: nameById.get(row.team_id) ?? row.team_id,
          opponentName: nameById.get(row.opponent_team_id) ?? row.opponent_team_id,
          week: row.week,
          resolved: row.resolved,
          outcome,
        };
      });
    }),
    myRivalryGame: teamProcedure.query(async ({ ctx }) => {
      const teamId = ctx.teamSession.teamId;
      const season = 2026;
      const currentWeek = getLineupDefaultWeek();
      await ensureAutoRivalryGames(season, currentWeek).catch(error => console.error("[myRivalryGame] automatic rivalry games failed:", error));
      const { data: existing, error } = await supabaseAdmin
        .from("rivalry_games")
        .select("id, opponent_team_id, week, declared_at")
        .eq("team_id", teamId)
        .eq("season", season)
        .maybeSingle();
      if (error) throw new Error("Unable to load rivalry game status");

      let opponentName: string | null = null;
      let currentWeekEligible = false;
      let weekKickedOff = false;
      const scheduleWeek = SCHEDULE_2026.find(w => w.week === currentWeek && w.type === "regular");
      if (scheduleWeek) {
        const { data: team } = await supabaseAdmin.from("teams").select("owner").eq("id", teamId).single();
        const myOwner = team?.owner;
        const matchup = scheduleWeek.matchups.find(([home, away]) => home === myOwner || away === myOwner);
        if (matchup) {
          const opponentOwner = matchup[0] === myOwner ? matchup[1] : matchup[0];
          const { data: opponentTeam } = await supabaseAdmin.from("teams").select("name").eq("owner", opponentOwner).single();
          opponentName = opponentTeam?.name ?? opponentOwner;
          // Only bother checking Tank01 if the owner hasn't already used
          // their one declaration this season -- no point in the extra
          // API call otherwise, since currentWeekEligible would be false
          // either way.
          if (!existing) {
            try {
              weekKickedOff = await hasWeekKickedOff(currentWeek, season);
            } catch {
              // If the kickoff check itself fails (e.g. Tank01 hiccup),
              // fail safe by treating the window as closed rather than
              // risking a late declaration slipping through.
              weekKickedOff = true;
            }
          }
          currentWeekEligible = !existing && !weekKickedOff;
        }
      }

      let declaredOpponentName: string | null = null;
      if (existing) {
        const { data: opponentTeam } = await supabaseAdmin.from("teams").select("name").eq("id", existing.opponent_team_id).single();
        declaredOpponentName = opponentTeam?.name ?? null;
      }

      // Both owners have this game as their rivalry game: it pays double.
      let doubled = false;
      if (existing) {
        const { data: opponentRow } = await supabaseAdmin.from("rivalry_games").select("id")
          .eq("season", season).eq("week", existing.week)
          .eq("team_id", existing.opponent_team_id).eq("opponent_team_id", teamId).limit(1);
        doubled = Boolean(opponentRow && opponentRow.length > 0);
      }

      return {
        declared: existing ? { week: existing.week, opponentName: declaredOpponentName, declaredAt: existing.declared_at, doubled } : null,
        currentWeek,
        currentWeekEligible,
        currentWeekOpponentName: opponentName,
        weekKickedOff,
      };
    }),
    declareRivalryGame: teamProcedure.mutation(async ({ ctx }) => {
      const teamId = ctx.teamSession.teamId;
      const season = 2026;
      const currentWeek = getLineupDefaultWeek();

      // One per season -- locks immediately on selection, no changing later.
      const { data: existing, error: existingError } = await supabaseAdmin
        .from("rivalry_games")
        .select("id")
        .eq("team_id", teamId)
        .eq("season", season)
        .maybeSingle();
      if (existingError) throw new Error("Unable to check rivalry game status");
      if (existing) throw new Error("You already have a rivalry game this season. Rivalry games you don't pick are assigned to week 14 automatically.");

      const scheduleWeek = SCHEDULE_2026.find(w => w.week === currentWeek && w.type === "regular");
      if (!scheduleWeek) throw new Error("The rivalry game can only be declared during a regular-season week.");

      // Owners must declare before the first real NFL game of the week
      // kicks off -- once any game that week has started, the window is
      // closed for everyone, regardless of when their own specific
      // matchup's games happen to be.
      let weekKickedOff: boolean;
      try {
        weekKickedOff = await hasWeekKickedOff(currentWeek, season);
      } catch {
        // Fail safe: if the kickoff check itself can't be verified, treat
        // the window as closed rather than risk a late declaration
        // slipping through.
        weekKickedOff = true;
      }
      if (weekKickedOff) throw new Error("This week's first game has already kicked off -- the rivalry game window is closed until next week.");

      const { data: team, error: teamError } = await supabaseAdmin.from("teams").select("owner, name").eq("id", teamId).single();
      if (teamError || !team) throw new Error("Unable to identify your team");
      const matchup = scheduleWeek.matchups.find(([home, away]) => home === team.owner || away === team.owner);
      if (!matchup) throw new Error("You don't have a matchup this week.");
      const opponentOwner = matchup[0] === team.owner ? matchup[1] : matchup[0];

      const { data: opponentTeam, error: opponentError } = await supabaseAdmin.from("teams")
        .select("id, name, phone_number, sms_trade_notifications").eq("owner", opponentOwner).single();
      if (opponentError || !opponentTeam) throw new Error("Unable to identify your opponent");

      const { error: insertError } = await supabaseAdmin.from("rivalry_games").insert({
        team_id: teamId,
        opponent_team_id: opponentTeam.id,
        week: currentWeek,
        season,
      });
      if (insertError) throw new Error("Unable to declare rivalry game");

      // Text the opponent, since they otherwise have no way to know
      // they've been challenged -- myRivalryGame only ever returns the
      // viewing owner's own declaration, not one made against them.
      // Awaited (not fire-and-forget), same reasoning as the trade
      // notifications: an un-awaited promise risks never completing in a
      // serverless environment where the function can terminate right
      // after the response is sent. Reuses the same phone_number/
      // sms_trade_notifications opt-in as trades, rather than a separate
      // toggle, to avoid a second parallel consent system for one
      // additional notification type.
      if (opponentTeam.sms_trade_notifications && opponentTeam.phone_number) {
        await sendSms(
          opponentTeam.phone_number,
          `🏈 WRC Fantasy: ${team.name} has declared this week's game against you a Rivalry Game!`,
        ).catch(error => console.error("[declareRivalryGame] SMS notification failed:", error));
      }

      const { data: opponentRow } = await supabaseAdmin.from("rivalry_games").select("id")
        .eq("season", season).eq("week", currentWeek)
        .eq("team_id", opponentTeam.id).eq("opponent_team_id", teamId).limit(1);
      return { declared: true, week: currentWeek, opponentName: opponentTeam.name, doubled: Boolean(opponentRow && opponentRow.length > 0) };
    }),
    commissionerFaabBids: commissionerProcedure
      .input(z.object({ week: z.number().int().min(1).max(22), season: z.number().int().min(2020).max(2100) }))
      .query(async ({ input }) => {
        const { data, error } = await supabaseAdmin
          .from("faab_bids")
          .select("id, team_id, team_name, player_id, player_name, player_pos, player_nfl_team, bid_amount, drop_player_id, drop_player_name, status, week, season, created_at")
          // Same as myFaabBids: this week's bids plus every still-pending one,
          // since the award the commissioner is about to run from this screen
          // processes all pending bids regardless of the week they carry.
          .or(`week.eq.${input.week},status.eq.pending`)
          .eq("season", input.season)
          .order("player_name", { ascending: true })
          .order("bid_amount", { ascending: false });
        if (error) throw new Error("Unable to load FAAB bids");
        return data ?? [];
      }),
    faabBidResults: publicProcedure
      .input(z.object({ season: z.number().int().min(2020).max(2100) }))
      .query(async ({ input }) => {
        // Full-transparency waiver results for the Transactions page: for every
        // resolved FAAB award, the winning bid plus every non-winning bid --
        // lost, and conditional-group bids that were skipped. Only resolved
        // bids are ever returned; pending bids are never exposed while a blind
        // auction is still open. Cancelled bids (withdrawn or voided) are left
        // out on purpose -- they weren't real losing attempts.
        const { data, error } = await supabaseAdmin
          .from("faab_bids")
          .select("player_id, player_name, team_name, bid_amount, drop_player_name, status, resolved_at, week")
          .eq("season", input.season)
          .in("status", ["won", "lost", "skipped"])
          .not("resolved_at", "is", null)
          .order("bid_amount", { ascending: false });
        if (error) throw new Error("Unable to load FAAB results");

        // Group by the award event: same player, same resolution moment. One
        // cron run resolves several players at the same resolved_at, so the
        // player_id is what separates them.
        type Group = { playerName: string; week: number | null; winnerTeamName: string; winnerAmount: number; others: Array<{ teamName: string; amount: number; status: string; dropPlayerName: string | null }> };
        const groups = new Map<string, Group>();
        for (const row of data ?? []) {
          const groupKey = `${row.player_id}|${row.resolved_at}`;
          let group = groups.get(groupKey);
          if (!group) { group = { playerName: row.player_name, week: row.week ?? null, winnerTeamName: "", winnerAmount: 0, others: [] }; groups.set(groupKey, group); }
          if (row.status === "won") { group.winnerTeamName = row.team_name; group.winnerAmount = Number(row.bid_amount); }
          else group.others.push({ teamName: row.team_name, amount: Number(row.bid_amount), status: row.status, dropPlayerName: row.drop_player_name ?? null });
        }
        // Only award events that had a winner (map to a real ADD in the feed)
        // and at least one non-winning bid (something to reveal) are useful.
        // matchKey lets the client attach this to its ADD row without a shared
        // timestamp: player + winning team + winning amount is effectively unique.
        return Array.from(groups.values())
          .filter(group => group.winnerTeamName && group.others.length > 0)
          .map(group => ({
            matchKey: `${group.playerName.toLowerCase().trim()}|${group.winnerTeamName.toLowerCase().trim()}|${group.winnerAmount}`,
            playerName: group.playerName,
            week: group.week,
            winnerTeamName: group.winnerTeamName,
            winnerAmount: group.winnerAmount,
            others: group.others.sort((a, b) => b.amount - a.amount),
          }));
      }),
    awardFaabBid: commissionerProcedure
      .input(z.object({ bidId: z.string().min(1).max(128) }))
      .mutation(async ({ input }) => {
        const { data: bid, error: bidError } = await supabaseAdmin
          .from("faab_bids")
          .select("id, team_id, team_name, player_id, player_name, player_pos, player_nfl_team, bid_amount, drop_player_id, drop_player_name, status, week, season, group_id, group_max_wins")
          .eq("id", input.bidId)
          .single();
        if (bidError || !bid || bid.status !== "pending") throw new Error("This pending FAAB bid was not found.");

        const resolvedAt = new Date().toISOString();
        const [{ error: winError }, { error: loseError }, { data: winningTeam, error: teamError }] = await Promise.all([
          supabaseAdmin.from("faab_bids").update({ status: "won", resolved_at: resolvedAt }).eq("id", bid.id),
          supabaseAdmin.from("faab_bids").update({ status: "lost", resolved_at: resolvedAt })
            .eq("player_id", bid.player_id).eq("week", bid.week).eq("season", bid.season).eq("status", "pending").neq("id", bid.id),
          supabaseAdmin.from("teams").select("faab").eq("id", bid.team_id).single(),
        ]);
        if (winError || loseError || teamError || !winningTeam) throw new Error("Unable to resolve FAAB bids");
        const remainingFaab = Math.max(0, Number(winningTeam.faab ?? 0) - Number(bid.bid_amount));
        const { error: faabError } = await supabaseAdmin.from("teams").update({ faab: remainingFaab }).eq("id", bid.team_id);
        if (faabError) throw new Error("Unable to deduct the winning FAAB bid");

        // Creates the players row if this free agent has never been
        // rostered in WRC (a name-only UPDATE silently did nothing for
        // those, and for DSTs stored under a different name).
        await rosterPlayerForTeam(await loadPlayerRows(), bid.team_id, {
          name: bid.player_name,
          position: bid.player_pos,
          nflTeam: bid.player_nfl_team,
        });
        if (bid.drop_player_id) {
          const { error: dropError } = await supabaseAdmin.from("players")
            .update({ team_id: null, acquisition: "FA", draft_round: null, draft_pick: null, dropped_at: new Date().toISOString() })
            .eq("id", bid.drop_player_id)
            .eq("team_id", bid.team_id);
          if (dropError) throw new Error("Unable to drop the selected player");
        }

        const moves = [{
          move_type: "ADD",
          team_name: bid.team_name,
          owner: bid.team_name,
          player_name: bid.player_name,
          player_pos: bid.player_pos,
          player_nfl_team: bid.player_nfl_team,
          faab_spent: bid.bid_amount,
          note: `FAAB $${bid.bid_amount} — Week ${bid.week}`,
        }];
        if (bid.drop_player_name) moves.push({
          move_type: "DROP",
          team_name: bid.team_name,
          owner: bid.team_name,
          player_name: bid.drop_player_name,
          player_pos: "—",
          player_nfl_team: "FA",
          faab_spent: null,
          note: `Dropped to make room for ${bid.player_name}`,
        });
        const { error: moveError } = await supabaseAdmin.from("roster_moves").insert(moves);
        if (moveError) throw new Error("FAAB was processed, but transaction history could not be written");

        // If this bid is part of a conditional group and awarding it brings
        // the group to its win limit, the group's remaining pending picks are
        // passed over -- mark them skipped so a later manual award or the cron
        // can't also award them (win-one/up-to-N). Default max_wins is 1, so a
        // single award closes out an ordinary conditional group.
        if (bid.group_id) {
          const maxWins = Math.max(1, Number(bid.group_max_wins ?? 1) || 1);
          const { data: groupWon } = await supabaseAdmin
            .from("faab_bids").select("id")
            .eq("team_id", bid.team_id).eq("group_id", bid.group_id).eq("status", "won");
          if ((groupWon?.length ?? 0) >= maxWins) {
            await supabaseAdmin.from("faab_bids")
              .update({ status: "skipped", resolved_at: resolvedAt })
              .eq("team_id", bid.team_id).eq("group_id", bid.group_id).eq("status", "pending");
          }
        }
        return { awarded: true, bidId: bid.id, playerName: bid.player_name, teamName: bid.team_name, remainingFaab };
      }),
    protections: teamProcedure.query(async ({ ctx }) => {
      const { data, error } = await supabaseAdmin
        .from("protections")
        .select("player_id, tier, forfeited_round")
        .eq("team_id", ctx.teamSession.teamId);
      if (error) throw new Error("Unable to load protections");
      return (data ?? []).map(row => ({ playerId: row.player_id, assignedRound: row.forfeited_round }));
    }),
    saveProtections: teamProcedure
      .input(z.object({
        slots: z.array(z.object({
          playerId: z.string().min(1).max(128),
          assignedRound: z.number().int().min(1).max(18).nullable(),
        })).max(3),
      }))
      .mutation(async ({ input, ctx }) => {
        if (isProtectionDeadlinePassed()) {
          throw new Error("The protection deadline has passed. Unprotected players are now in the draft pool.");
        }
        const teamId = ctx.teamSession.teamId;
        const { data: roster, error: rosterError } = await supabaseAdmin
          .from("players")
          .select("id, draft_round")
          .eq("team_id", teamId);
        if (rosterError) throw new Error("Unable to validate your roster protections");
        const validated = validateProtectionSubmission(
          input.slots,
          (roster ?? []).map(player => ({ id: player.id, draftRound: player.draft_round })),
        );
        const { error: deleteError } = await supabaseAdmin
          .from("protections")
          .delete()
          .eq("team_id", teamId);
        if (deleteError) throw new Error("Unable to replace protections");
        if (validated.length) {
          const { error: insertError } = await supabaseAdmin.from("protections").insert(
            validated.map(slot => ({
              team_id: teamId,
              player_id: slot.playerId,
              tier: slot.tier,
              forfeited_round: slot.forfeitedRound,
              submitted: true,
            })),
          );
          if (insertError) throw new Error("Unable to save protections");
        }
        return { slots: validated.map(slot => ({ playerId: slot.playerId, assignedRound: slot.forfeitedRound })) };
      }),
    tradeTeamData: teamProcedure
      .input(z.object({ teamName: z.string().min(1).max(128) }))
      .query(async ({ input }) => {
        const { data: team, error: teamError } = await supabaseAdmin
          .from("teams")
          .select("id, faab")
          .eq("name", input.teamName)
          .maybeSingle();
        if (teamError || !team) throw new Error("Trade team was not found");
        const [{ data: roster, error: rosterError }, { data: picks, error: picksError }] = await Promise.all([
          supabaseAdmin.from("players").select("id, name, position, nfl_team").eq("team_id", team.id).order("position").order("name"),
          supabaseAdmin.from("traded_picks").select("year, round, original_team_id").eq("current_owner_team_id", team.id).in("year", TRADEABLE_PICK_YEARS as number[]).order("year").order("round"),
        ]);
        if (rosterError || picksError) throw new Error("Unable to load trade assets");
        return {
          teamId: team.id,
          faab: Number(team.faab ?? 0),
          roster: roster ?? [],
          ownedPicks: (picks ?? []).map(pick => ({ year: pick.year, round: pick.round, originalTeamId: pick.original_team_id })),
        };
      }),
    tradeInbox: teamProcedure.query(async ({ ctx }) => {
      const { data, error } = await supabaseAdmin
        .from("trade_proposals")
        .select("id, from_team_id, to_team_id, give_player_ids, receive_player_ids, faab_amount, receive_faab_amount, give_picks, receive_picks, note, status, created_at")
        .eq("to_team_id", ctx.teamSession.teamId)
        .order("created_at", { ascending: false });
      if (error) throw new Error("Unable to load trade proposals");
      return data ?? [];
    }),
    tradeSent: teamProcedure.query(async ({ ctx }) => {
      // Mirror of tradeInbox, but for proposals this team has sent rather
      // than received -- previously there was no way to see your own
      // outgoing proposals at all once sent, they'd just silently vanish
      // from view until the other owner acted on them.
      const { data, error } = await supabaseAdmin
        .from("trade_proposals")
        .select("id, from_team_id, to_team_id, give_player_ids, receive_player_ids, faab_amount, receive_faab_amount, give_picks, receive_picks, note, status, created_at")
        .eq("from_team_id", ctx.teamSession.teamId)
        .order("created_at", { ascending: false });
      if (error) throw new Error("Unable to load sent trade proposals");
      return data ?? [];
    }),
    // Withdraw an outgoing proposal the acting team made that's still pending.
    // The from_team_id + status="pending" filter is the guard: it's what stops
    // a team cancelling another team's proposal, or cancelling one the recipient
    // has already accepted/declined/countered (same shape as cancelFaabBid). No
    // roster/FAAB/pick changes happen on a pending proposal, so cancelling it is
    // purely a status flip -- nothing to unwind.
    cancelTradeProposal: teamProcedure
      .input(z.object({ proposalId: z.string().uuid() }))
      .mutation(async ({ input, ctx }) => {
        const { data, error } = await supabaseAdmin
          .from("trade_proposals")
          .update({ status: "cancelled" })
          .eq("id", input.proposalId)
          .eq("from_team_id", ctx.teamSession.teamId)
          .eq("status", "pending")
          .select("id")
          .maybeSingle();
        if (error) throw new Error(`Unable to withdraw this proposal: ${error.message}`);
        if (!data) throw new Error("This proposal can't be withdrawn -- it may have already been responded to, or doesn't belong to your team.");
        return { cancelled: true };
      }),
    createTradeProposal: teamProcedure
      .input(z.object({
        toTeamId: z.string().min(1).max(128),
        givePlayerNames: z.array(z.string().min(1).max(128)).max(30),
        receivePlayerNames: z.array(z.string().min(1).max(128)).max(30),
        giveFaab: z.number().int().min(0).max(10_000),
        receiveFaab: z.number().int().min(0).max(10_000),
        givePicks: z.array(z.object({ year: z.number().int().refine(isTradeablePickYear, "Picks for that draft are no longer tradeable"), round: z.number().int().min(1).max(18), originalTeamId: z.string().min(1).max(128).optional() })).max(36),
        receivePicks: z.array(z.object({ year: z.number().int().refine(isTradeablePickYear, "Picks for that draft are no longer tradeable"), round: z.number().int().min(1).max(18), originalTeamId: z.string().min(1).max(128).optional() })).max(36),
        note: z.string().max(1_000),
        counterToId: z.string().uuid().nullable(),
      }))
      .mutation(async ({ input, ctx }) => {
        const fromTeamId = ctx.teamSession.teamId;
        if (isTradeDeadlinePassed()) throw new Error(tradeDeadlineError());
        if (input.toTeamId === fromTeamId) throw new Error("You cannot propose a trade to your own team.");
        const unique = <T,>(items: T[], key: (item: T) => string) => new Set(items.map(key)).size === items.length;
        if (!unique(input.givePlayerNames, name => name.toLowerCase()) || !unique(input.receivePlayerNames, name => name.toLowerCase())
          || !unique(input.givePicks, pick => `${pick.year}-${pick.round}-${pick.originalTeamId ?? "legacy"}`) || !unique(input.receivePicks, pick => `${pick.year}-${pick.round}-${pick.originalTeamId ?? "legacy"}`)) {
          throw new Error("Each trade asset may only be included once.");
        }
        const [fromTeamResponse, toTeamResponse, givePlayersResponse, receivePlayersResponse, givePicksResponse, receivePicksResponse] = await Promise.all([
          supabaseAdmin.from("teams").select("id, name, faab").eq("id", fromTeamId).single(),
          supabaseAdmin.from("teams").select("id, name, faab, phone_number, sms_trade_notifications").eq("id", input.toTeamId).single(),
          input.givePlayerNames.length ? supabaseAdmin.from("players").select("name").eq("team_id", fromTeamId).in("name", input.givePlayerNames) : Promise.resolve({ data: [], error: null }),
          input.receivePlayerNames.length ? supabaseAdmin.from("players").select("name").eq("team_id", input.toTeamId).in("name", input.receivePlayerNames) : Promise.resolve({ data: [], error: null }),
          input.givePicks.length ? supabaseAdmin.from("traded_picks").select("year, round, original_team_id").eq("current_owner_team_id", fromTeamId).in("year", input.givePicks.map(pick => pick.year)) : Promise.resolve({ data: [], error: null }),
          input.receivePicks.length ? supabaseAdmin.from("traded_picks").select("year, round, original_team_id").eq("current_owner_team_id", input.toTeamId).in("year", input.receivePicks.map(pick => pick.year)) : Promise.resolve({ data: [], error: null }),
        ]);
        if (fromTeamResponse.error || toTeamResponse.error || !fromTeamResponse.data || !toTeamResponse.data
          || givePlayersResponse.error || receivePlayersResponse.error || givePicksResponse.error || receivePicksResponse.error) {
          throw new Error("Unable to validate trade assets");
        }
        if (Number(fromTeamResponse.data.faab ?? 0) < input.giveFaab || Number(toTeamResponse.data.faab ?? 0) < input.receiveFaab) {
          throw new Error("One team no longer has the FAAB included in this proposal.");
        }
        if ((givePlayersResponse.data?.length ?? 0) !== input.givePlayerNames.length || (receivePlayersResponse.data?.length ?? 0) !== input.receivePlayerNames.length) {
          throw new Error("One or more selected players are no longer on the proposed roster.");
        }
        const hasEveryPick = (owned: Array<{ year: number; round: number; original_team_id: string }> | null, picks: Array<{ year: number; round: number; originalTeamId?: string }>) =>
          picks.every(pick => owned?.some(candidate => candidate.year === pick.year && candidate.round === pick.round && (!pick.originalTeamId || candidate.original_team_id === pick.originalTeamId)));
        if (!hasEveryPick(givePicksResponse.data, input.givePicks) || !hasEveryPick(receivePicksResponse.data, input.receivePicks)) {
          throw new Error("One or more selected draft picks are no longer owned by the proposed team.");
        }
        if (input.counterToId) {
          const { data: original, error } = await supabaseAdmin.from("trade_proposals")
            .select("id, from_team_id, to_team_id, status").eq("id", input.counterToId).single();
          if (error || !original || original.status !== "pending" || original.to_team_id !== fromTeamId || original.from_team_id !== input.toTeamId) {
            throw new Error("Only the recipient of a pending proposal may send its counter-offer.");
          }
        }
        const { data: proposal, error: insertError } = await supabaseAdmin.from("trade_proposals").insert({
          from_team_id: fromTeamId,
          to_team_id: input.toTeamId,
          give_player_ids: input.givePlayerNames,
          receive_player_ids: input.receivePlayerNames,
          faab_amount: input.giveFaab,
          receive_faab_amount: input.receiveFaab,
          give_picks: input.givePicks,
          receive_picks: input.receivePicks,
          note: input.note.trim(),
          status: "pending",
          counter_to_id: input.counterToId,
        }).select("id").single();
        if (insertError || !proposal) throw new Error("Unable to create trade proposal");
        if (input.counterToId) {
          const { error } = await supabaseAdmin.from("trade_proposals").update({ status: "countered" }).eq("id", input.counterToId);
          if (error) throw new Error("Counter-offer was created, but the original proposal could not be closed.");
        }
        // Text the recipient if they've opted in. Awaited (not
        // fire-and-forget) since an un-awaited promise risks never actually
        // completing in a serverless environment, where the function can
        // terminate right after the response is sent, before a background
        // task finishes. sendSms already returns a result object rather
        // than throwing, so a Twilio failure here still can't break the
        // proposal itself, which has already been successfully created by
        // this point.
        if (toTeamResponse.data.sms_trade_notifications && toTeamResponse.data.phone_number) {
          const kind = input.counterToId ? "counter-offer" : "trade proposal";
          await sendSms(
            toTeamResponse.data.phone_number,
            `🏈 WRC Fantasy: ${fromTeamResponse.data.name} sent you a ${kind}. Respond here: https://wrcfantasyfootball.com/trades`,
          ).catch(error => console.error("[createTradeProposal] SMS notification failed:", error));
        }
        return { id: proposal.id, recipientName: toTeamResponse.data.name, isCounter: Boolean(input.counterToId) };
      }),
    respondToTradeProposal: teamProcedure
      .input(z.object({ proposalId: z.string().uuid(), action: z.enum(["accepted", "declined"]) }))
      .mutation(async ({ input, ctx }) => {
        const recipientTeamId = ctx.teamSession.teamId;
        // Declining and cancelling stay open after the deadline so a stale
        // proposal can still be cleared; only accepting is blocked.
        if (input.action === "accepted" && isTradeDeadlinePassed()) throw new Error(tradeDeadlineError());
        const { data: proposal, error: proposalError } = await supabaseAdmin.from("trade_proposals")
          .select("id, from_team_id, to_team_id, give_player_ids, receive_player_ids, faab_amount, receive_faab_amount, give_picks, receive_picks, note, status")
          .eq("id", input.proposalId).eq("to_team_id", recipientTeamId).single();
        if (proposalError || !proposal || proposal.status !== "pending") throw new Error("This pending proposal is not available to your team.");
        if (input.action === "declined") {
          const { error } = await supabaseAdmin.from("trade_proposals").update({ status: "declined" }).eq("id", proposal.id).eq("to_team_id", recipientTeamId);
          if (error) throw new Error("Unable to decline trade proposal");
          const { data: fromTeamPhone } = await supabaseAdmin.from("teams")
            .select("name, phone_number, sms_trade_notifications").eq("id", proposal.from_team_id).single();
          const { data: decliningTeam } = await supabaseAdmin.from("teams").select("name").eq("id", recipientTeamId).single();
          if (fromTeamPhone?.sms_trade_notifications && fromTeamPhone.phone_number) {
            await sendSms(
              fromTeamPhone.phone_number,
              `🏈 WRC Fantasy: ${decliningTeam?.name ?? "The other owner"} declined your trade proposal.`,
            ).catch(error => console.error("[respondToTradeProposal] SMS notification failed:", error));
          }
          return { status: "declined" as const };
        }

        const givePlayers = (proposal.give_player_ids ?? []) as string[];
        const receivePlayers = (proposal.receive_player_ids ?? []) as string[];
        const givePicks = (proposal.give_picks ?? []) as Array<{ year: number; round: number; originalTeamId?: string }>;
        const receivePicks = (proposal.receive_picks ?? []) as Array<{ year: number; round: number; originalTeamId?: string }>;
        const [fromTeamResponse, toTeamResponse, fromPlayersResponse, toPlayersResponse, fromPicksResponse, toPicksResponse] = await Promise.all([
          supabaseAdmin.from("teams").select("id, name, faab, phone_number, sms_trade_notifications").eq("id", proposal.from_team_id).single(),
          supabaseAdmin.from("teams").select("id, name, faab").eq("id", proposal.to_team_id).single(),
          givePlayers.length ? supabaseAdmin.from("players").select("name, position, nfl_team").eq("team_id", proposal.from_team_id).in("name", givePlayers) : Promise.resolve({ data: [], error: null }),
          receivePlayers.length ? supabaseAdmin.from("players").select("name, position, nfl_team").eq("team_id", proposal.to_team_id).in("name", receivePlayers) : Promise.resolve({ data: [], error: null }),
          givePicks.length ? supabaseAdmin.from("traded_picks").select("year, round, original_team_id").eq("current_owner_team_id", proposal.from_team_id).in("year", givePicks.map(pick => pick.year)) : Promise.resolve({ data: [], error: null }),
          receivePicks.length ? supabaseAdmin.from("traded_picks").select("year, round, original_team_id").eq("current_owner_team_id", proposal.to_team_id).in("year", receivePicks.map(pick => pick.year)) : Promise.resolve({ data: [], error: null }),
        ]);
        if (fromTeamResponse.error || toTeamResponse.error || !fromTeamResponse.data || !toTeamResponse.data || fromPlayersResponse.error || toPlayersResponse.error || fromPicksResponse.error || toPicksResponse.error) {
          throw new Error("Unable to validate trade assets for acceptance.");
        }
        const hasEveryPick = (owned: Array<{ year: number; round: number; original_team_id: string }> | null, picks: Array<{ year: number; round: number; originalTeamId?: string }>) =>
          picks.every(pick => owned?.some(candidate => candidate.year === pick.year && candidate.round === pick.round && (!pick.originalTeamId || candidate.original_team_id === pick.originalTeamId)));
        if ((fromPlayersResponse.data?.length ?? 0) !== givePlayers.length || (toPlayersResponse.data?.length ?? 0) !== receivePlayers.length
          || !hasEveryPick(fromPicksResponse.data, givePicks) || !hasEveryPick(toPicksResponse.data, receivePicks)
          || Number(fromTeamResponse.data.faab ?? 0) < Number(proposal.faab_amount ?? 0)
          || Number(toTeamResponse.data.faab ?? 0) < Number(proposal.receive_faab_amount ?? 0)) {
          throw new Error("This proposal can no longer be accepted because one or more assets changed.");
        }

        const fromTeam = fromTeamResponse.data;
        const toTeam = toTeamResponse.data;
        const [outgoingMoves, incomingMoves] = await Promise.all([
          Promise.all(givePlayers.map(name => supabaseAdmin.from("players").update({ team_id: toTeam.id }).eq("name", name).eq("team_id", fromTeam.id))),
          Promise.all(receivePlayers.map(name => supabaseAdmin.from("players").update({ team_id: fromTeam.id }).eq("name", name).eq("team_id", toTeam.id))),
        ]);
        if ([...outgoingMoves, ...incomingMoves].some(result => result.error)) throw new Error("Unable to move all trade players.");
        const fromFaab = Number(fromTeam.faab ?? 0) - Number(proposal.faab_amount ?? 0) + Number(proposal.receive_faab_amount ?? 0);
        const toFaab = Number(toTeam.faab ?? 0) - Number(proposal.receive_faab_amount ?? 0) + Number(proposal.faab_amount ?? 0);
        const [{ error: fromFaabError }, { error: toFaabError }, ...pickTransfers] = await Promise.all([
          supabaseAdmin.from("teams").update({ faab: fromFaab }).eq("id", fromTeam.id),
          supabaseAdmin.from("teams").update({ faab: toFaab }).eq("id", toTeam.id),
          ...givePicks.map(pick => {
            const update = supabaseAdmin.from("traded_picks").update({ current_owner_team_id: toTeam.id }).eq("year", pick.year).eq("round", pick.round).eq("current_owner_team_id", fromTeam.id);
            return pick.originalTeamId ? update.eq("original_team_id", pick.originalTeamId) : update;
          }),
          ...receivePicks.map(pick => {
            const update = supabaseAdmin.from("traded_picks").update({ current_owner_team_id: fromTeam.id }).eq("year", pick.year).eq("round", pick.round).eq("current_owner_team_id", toTeam.id);
            return pick.originalTeamId ? update.eq("original_team_id", pick.originalTeamId) : update;
          }),
        ]);
        if (fromFaabError || toFaabError || pickTransfers.some(result => result.error)) throw new Error("Unable to transfer all trade FAAB or draft picks.");
        const { error: statusError } = await supabaseAdmin.from("trade_proposals").update({ status: "accepted" }).eq("id", proposal.id).eq("to_team_id", recipientTeamId);
        if (statusError) throw new Error("Trade assets moved, but the proposal could not be finalized.");

        const playerMeta = new Map([...fromPlayersResponse.data ?? [], ...toPlayersResponse.data ?? []].map(player => [player.name, player]));
        const transactionRows = [
          ...givePlayers.map(name => ({ move_type: "TRADE", team_name: fromTeam.name, owner: fromTeam.name, player_name: name, player_pos: playerMeta.get(name)?.position ?? "—", player_nfl_team: playerMeta.get(name)?.nfl_team ?? "—", faab_spent: null, note: `Traded to ${toTeam.name}` })),
          ...receivePlayers.map(name => ({ move_type: "TRADE", team_name: toTeam.name, owner: toTeam.name, player_name: name, player_pos: playerMeta.get(name)?.position ?? "—", player_nfl_team: playerMeta.get(name)?.nfl_team ?? "—", faab_spent: null, note: `Traded to ${fromTeam.name}` })),
          ...givePicks.map(pick => ({ move_type: "TRADE", team_name: fromTeam.name, owner: fromTeam.name, player_name: `${pick.year} Rd ${pick.round} Pick`, player_pos: "PICK", player_nfl_team: "—", faab_spent: null, note: `Pick traded to ${toTeam.name}` })),
          ...receivePicks.map(pick => ({ move_type: "TRADE", team_name: toTeam.name, owner: toTeam.name, player_name: `${pick.year} Rd ${pick.round} Pick`, player_pos: "PICK", player_nfl_team: "—", faab_spent: null, note: `Pick traded to ${fromTeam.name}` })),
        ];
        if (transactionRows.length) {
          const { error } = await supabaseAdmin.from("roster_moves").insert(transactionRows);
          if (error) throw new Error("Trade completed, but transaction history could not be written.");
        }
        if (fromTeamResponse.data.sms_trade_notifications && fromTeamResponse.data.phone_number) {
          await sendSms(
            fromTeamResponse.data.phone_number,
            `🏈 WRC Fantasy: ${toTeam.name} accepted your trade proposal! It's now final.`,
          ).catch(error => console.error("[respondToTradeProposal] SMS notification failed:", error));
        }
        // League wide alert. Awaited (not fire and forget) so a serverless
        // function can't end before the texts go out; sendSms returns a result
        // rather than throwing, and the whole block is guarded so it can't undo
        // a finished trade. Safe to reach this point more than once only in
        // theory: the status !== "pending" check at the top of this mutation
        // already rejects a second accept of the same proposal.
        try {
          // Until supabase_league_trade_alerts.sql has run the column is missing
          // and the first select errors; retry without it so everyone still gets
          // the alert. Only for that specific error -- retrying on any failure
          // would drop the opt-out field from the rows and text owners who had
          // switched alerts off.
          let alertTeams: AlertTeam[] | null = null;
          const withColumn = await supabaseAdmin.from("teams").select("id, phone_number, sms_league_trade_alerts");
          if (!withColumn.error) {
            alertTeams = withColumn.data as AlertTeam[];
          } else if (isMissingAlertColumnError(withColumn.error)) {
            const withoutColumn = await supabaseAdmin.from("teams").select("id, phone_number");
            if (withoutColumn.error) throw new Error(withoutColumn.error.message);
            alertTeams = withoutColumn.data as AlertTeam[];
          } else {
            throw new Error(withColumn.error.message);
          }
          const numbers = tradeAlertRecipients(alertTeams ?? [], [proposal.from_team_id]);
          await Promise.allSettled(numbers.map(number => sendSms(number, TRADE_ALERT_TEXT)));
        } catch (error) {
          console.error("[respondToTradeProposal] trade alert failed:", error);
        }
        return { status: "accepted" as const, fromTeamName: fromTeam.name, toTeamName: toTeam.name };
      }),
    commissionerDraftAction: commissionerProcedure
      .input(z.object({ action: z.enum(["start", "togglePause", "skip", "reset"]) }))
      .mutation(async ({ input }) => {
        const { data: state, error: stateError } = await supabaseAdmin.from("draft_state").select("started, paused, complete, current_round, current_pick, pick_deadline_at, paused_at").eq("id", 1).single();
        if (stateError || !state) throw new Error("Unable to load draft state");
        if (input.action === "reset") {
          // Capture who was drafted BEFORE deleting the picks, so we can
          // undo their roster assignment too. Reset previously only cleared
          // draft_picks/draft_state -- it never touched the players table,
          // so anyone drafted before a reset stayed permanently attached to
          // that team even though the draft clock said nothing had happened
          // yet. Re-drafting them afterward would find them already
          // rostered and could behave unpredictably.
          const { data: picksBeingCleared, error: picksFetchError } = await supabaseAdmin.from("draft_picks").select("player_name");
          if (picksFetchError) throw new Error("Unable to read draft picks before reset.");
          const { error: deleteError } = await supabaseAdmin.from("draft_picks").delete().neq("id", 0);
          if (deleteError) throw new Error("Unable to reset draft picks");
          for (const { player_name } of picksBeingCleared ?? []) {
            const { error: unrosterError } = await supabaseAdmin.from("players")
              .update({ team_id: null, draft_round: null, draft_pick: null, acquisition: "FA" })
              .ilike("name", player_name);
            if (unrosterError) throw new Error(`Draft picks were cleared, but ${player_name} could not be un-rostered.`);
          }
          const { error } = await supabaseAdmin.from("draft_state").update({
            started: false, paused: false, complete: false, current_round: 1, current_pick: 0,
            timer_seconds: WRC_DRAFT_TIMER_SECONDS, pick_deadline_at: null, paused_at: null, updated_at: new Date().toISOString(),
          }).eq("id", 1);
          if (error) throw new Error("Unable to reset draft state");
          return { action: "reset" as const };
        }
        // pick_deadline_at is an absolute timestamp, not a countdown number.
        // Every browser/device computes remaining time as
        // (pick_deadline_at - now), so a page refresh or a second device
        // always shows the exact same true remaining time -- nothing
        // resets, nothing drifts. Pausing preserves the remaining time
        // exactly: on pause we just remember when it happened (paused_at);
        // on resume we push pick_deadline_at forward by exactly how long
        // the pause lasted, rather than restarting the clock.
        const patch = input.action === "start"
          ? { started: true, paused: false, complete: false, current_round: 1, current_pick: 0, timer_seconds: WRC_DRAFT_TIMER_SECONDS, pick_deadline_at: new Date(Date.now() + WRC_DRAFT_TIMER_SECONDS * 1000).toISOString(), paused_at: null }
          : input.action === "togglePause"
            ? (state.paused
                ? { paused: false, pick_deadline_at: state.pick_deadline_at && state.paused_at ? new Date(new Date(state.pick_deadline_at).getTime() + (Date.now() - new Date(state.paused_at).getTime())).toISOString() : state.pick_deadline_at, paused_at: null }
                : { paused: true, paused_at: new Date().toISOString() })
            : await (async () => {
                const staticRound1Order = DRAFT_PICKS_2026.filter(p => p.round === 1).map(p => p.owner);
                const protectedSlots = await getProtectedDraftSlots(staticRound1Order);
                return { ...nextDraftState(state.current_round, state.current_pick, protectedSlots), pick_deadline_at: new Date(Date.now() + WRC_DRAFT_TIMER_SECONDS * 1000).toISOString(), paused_at: null };
              })();
        const { error } = await supabaseAdmin.from("draft_state").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", 1);
        if (error) throw new Error("Unable to update draft state");
        return { action: input.action };
      }),
    makeDraftPick: teamProcedure
      .input(z.object({ playerName: z.string().min(1).max(128), playerPos: z.string().min(1).max(8), playerNflTeam: z.string().min(1).max(8) }))
      .mutation(async ({ input, ctx }) => {
        const { data: state, error: stateError } = await supabaseAdmin.from("draft_state")
          .select("started, paused, complete, current_round, current_pick").eq("id", 1).single();
        if (stateError || !state) throw new Error("Unable to load draft state");
        if (!state.started || state.paused || state.complete) throw new Error("The draft is not currently accepting picks.");
        await releaseUnprotectedPlayers();
        const overall = (state.current_round - 1) * WRC_DRAFT_TOTAL_TEAMS + state.current_pick + 1;
        const { data: lottery } = await supabaseAdmin.from("draft_lottery").select("result_owners, reveal_status, reveal_started_at").eq("id", 1).maybeSingle();
        const revealComplete = lottery?.reveal_status === "running" && lottery?.reveal_started_at && Date.now() - new Date(lottery.reveal_started_at).getTime() >= 6 * 45_000;
        const resultOwners = revealComplete && isValidDraftLotteryResult(lottery?.result_owners) ? lottery.result_owners : null;
        const order = applyDraftLottery(DRAFT_PICKS_2026, resultOwners);
        const currentPick = order.find(pick => pick.overall === overall);
        if (!currentPick) throw new Error("Unable to identify the current draft pick.");
        const expectedTeamId = WRC_DRAFT_OWNER_TEAM_IDS[currentPick.owner];
        if (!ctx.teamSession.isCommissioner && ctx.teamSession.teamId !== expectedTeamId) throw new Error("It is not your team’s turn to draft.");
        const draftPlayer = findDraftUniversePlayer({ name: input.playerName, pos: input.playerPos, nflTeam: input.playerNflTeam });
        if (!draftPlayer) throw new Error("This player is not in the validated 2026 WRC draft pool.");
        const { data: existingPick, error: existingPickError } = await supabaseAdmin.from("draft_picks").select("id").eq("player_name", draftPlayer.name).maybeSingle();
        if (existingPickError) throw new Error("Unable to verify player availability");
        if (existingPick) throw new Error("This player has already been drafted.");
        const { data: rosteredPlayer, error: rosteredPlayerError } = await supabaseAdmin
          .from("players")
          .select("id, team_id")
          .ilike("name", draftPlayer.name)
          .maybeSingle();
        if (rosteredPlayerError) throw new Error("Unable to verify protected player availability.");
        if (rosteredPlayer?.team_id) {
          const { data: protection, error: protectionError } = await supabaseAdmin
            .from("protections")
            .select("player_id")
            .eq("player_id", rosteredPlayer.id)
            .maybeSingle();
          if (protectionError) throw new Error("Unable to verify protected player availability.");
          if (protection) throw new Error("This player is protected and cannot be drafted.");
        }

        const teamNameResponse = await supabaseAdmin.from("teams").select("name").eq("id", expectedTeamId).single();
        if (teamNameResponse.error || !teamNameResponse.data) throw new Error("Unable to identify the drafting team.");

        // Atomically claim this exact (round, pick) slot BEFORE writing
        // anything else. If two picks are submitted for the same slot at
        // nearly the same moment (e.g. two owners clicking the same
        // popular player within milliseconds of each other), both would
        // otherwise reach the draft_picks insert below with identical
        // round/pick values -- one succeeds, the other hits a raw
        // "duplicate key" database error with no useful explanation, even
        // though the draft actually did advance correctly for everyone
        // else. Claiming the slot first via a conditional update (only
        // succeeds if current_round/current_pick still match what we read
        // above) means the losing request finds out immediately, cleanly,
        // and never writes a pick at all.
        const staticRound1Order = DRAFT_PICKS_2026.filter(p => p.round === 1).map(p => p.owner);
        const protectedSlots = await getProtectedDraftSlots(staticRound1Order);
        const { data: claimedState, error: claimError } = await supabaseAdmin.from("draft_state").update({
          ...nextDraftState(state.current_round, state.current_pick, protectedSlots),
          pick_deadline_at: new Date(Date.now() + WRC_DRAFT_TIMER_SECONDS * 1000).toISOString(),
          paused_at: null,
          updated_at: new Date().toISOString(),
        }).eq("id", 1).eq("current_round", state.current_round).eq("current_pick", state.current_pick)
          .select("current_round, current_pick");
        if (claimError) throw new Error("Unable to advance the draft clock.");
        if (!claimedState || claimedState.length === 0) {
          throw new Error("Someone else just picked for this slot and the draft has already moved on. Please refresh and try your pick again.");
        }

        const { data: savedPick, error: pickError } = await supabaseAdmin.from("draft_picks").insert({
          round: state.current_round,
          pick: state.current_pick,
          overall,
          team_name: teamNameResponse.data.name,
          owner: currentPick.owner,
          player_name: draftPlayer.name,
          player_pos: draftPlayer.pos,
          player_nfl_team: draftPlayer.nflTeam,
        }).select("id, round, pick, overall, team_name, owner, player_name, player_pos, player_nfl_team, picked_at").single();
        if (pickError || !savedPick) throw new Error(`Unable to record draft pick${pickError ? `: ${pickError.message}` : ""}`);
        const rosterResult = rosteredPlayer
          ? await supabaseAdmin.from("players").update({
              team_id: expectedTeamId,
              acquisition: `Rd ${state.current_round}`,
              draft_round: state.current_round,
              draft_pick: overall,
            }).eq("id", rosteredPlayer.id)
          : await supabaseAdmin.from("players").insert({
              id: makePlayerId(expectedTeamId, draftPlayer.name),
              team_id: expectedTeamId,
              name: draftPlayer.name,
              position: draftPlayer.pos,
              nfl_team: draftPlayer.nflTeam,
              acquisition: `Rd ${state.current_round}`,
              draft_round: state.current_round,
              draft_pick: overall,
              status: "active",
              season_fpts: 0,
              fpg: 0,
              bye_week: draftPlayer.bye ?? 0,
              stats: {},
              is_starter: false,
            });
        const rosterError = rosterResult.error;
        if (rosterError) throw new Error(`Draft pick was saved, but the team roster could not be updated: ${rosterError.message}`);
        // Remove this player from EVERY team's private draft queue now that
        // they're actually drafted -- previously queues only greyed the
        // player out with a strikethrough client-side and left the row in
        // place. This clears it for all teams, not just the one who picked.
        const { error: queueCleanupError } = await supabaseAdmin
          .from("draft_queue")
          .delete()
          .ilike("player_name", draftPlayer.name);
        if (queueCleanupError) {
          // Non-fatal: the pick and roster are already saved successfully;
          // a stale queue row is a cosmetic leftover, not worth failing the
          // whole pick submission over.
          console.error("Failed to remove drafted player from team queues:", queueCleanupError);
        }
        return { pick: savedPick, complete: state.current_round === WRC_DRAFT_TOTAL_ROUNDS && state.current_pick === WRC_DRAFT_TOTAL_TEAMS - 1 };
      }),
    // Lets the commissioner correct an already-recorded pick (e.g. the
    // wrong player got selected by mistake) without needing a full Reset,
    // which would wipe every pick in the draft. Un-rosters whoever was
    // previously assigned to this pick and rosters the corrected player in
    // their place, updating the draft_picks row itself to match.
    commissionerEditDraftPick: commissionerProcedure
      .input(z.object({
        pickId: z.number().int(),
        newPlayerName: z.string().min(1).max(128),
        newPlayerPos: z.string().min(1).max(8),
        newPlayerNflTeam: z.string().min(1).max(8),
      }))
      .mutation(async ({ input }) => {
        const { data: existingPick, error: pickFetchError } = await supabaseAdmin
          .from("draft_picks").select("*").eq("id", input.pickId).single();
        if (pickFetchError || !existingPick) throw new Error("Unable to find that draft pick.");

        const draftPlayer = findDraftUniversePlayer({ name: input.newPlayerName, pos: input.newPlayerPos, nflTeam: input.newPlayerNflTeam });
        if (!draftPlayer) throw new Error("This player is not in the validated 2026 WRC draft pool.");

        if (draftPlayer.name.toLowerCase() === existingPick.player_name.toLowerCase()) {
          return { pick: existingPick, unchanged: true as const };
        }

        const { data: conflictingPick, error: conflictError } = await supabaseAdmin
          .from("draft_picks").select("id").ilike("player_name", draftPlayer.name).neq("id", input.pickId).maybeSingle();
        if (conflictError) throw new Error("Unable to verify player availability.");
        if (conflictingPick) throw new Error("This player has already been drafted for a different pick.");

        const { data: newRosteredPlayer, error: newRosteredError } = await supabaseAdmin
          .from("players").select("id, team_id").ilike("name", draftPlayer.name).maybeSingle();
        if (newRosteredError) throw new Error("Unable to verify player availability.");
        if (newRosteredPlayer?.team_id) {
          const { data: protection, error: protectionError } = await supabaseAdmin
            .from("protections").select("player_id").eq("player_id", newRosteredPlayer.id).maybeSingle();
          if (protectionError) throw new Error("Unable to verify protected player availability.");
          if (protection) throw new Error("This player is protected and cannot be assigned to a pick.");
        }

        const teamId = WRC_DRAFT_OWNER_TEAM_IDS[existingPick.owner];
        if (!teamId) throw new Error("Unable to identify the team for this pick.");

        const { error: unrosterError } = await supabaseAdmin.from("players")
          .update({ team_id: null, draft_round: null, draft_pick: null, acquisition: "FA" })
          .ilike("name", existingPick.player_name);
        if (unrosterError) throw new Error(`Unable to un-roster ${existingPick.player_name}.`);

        const rosterResult = newRosteredPlayer
          ? await supabaseAdmin.from("players").update({
              team_id: teamId,
              acquisition: `Rd ${existingPick.round}`,
              draft_round: existingPick.round,
              draft_pick: existingPick.overall,
            }).eq("id", newRosteredPlayer.id)
          : await supabaseAdmin.from("players").insert({
              id: makePlayerId(teamId, draftPlayer.name),
              team_id: teamId,
              name: draftPlayer.name,
              position: draftPlayer.pos,
              nfl_team: draftPlayer.nflTeam,
              acquisition: `Rd ${existingPick.round}`,
              draft_round: existingPick.round,
              draft_pick: existingPick.overall,
              status: "active",
              season_fpts: 0,
              fpg: 0,
              bye_week: draftPlayer.bye ?? 0,
              stats: {},
              is_starter: false,
            });
        if (rosterResult.error) throw new Error(`Unable to roster ${draftPlayer.name}: ${rosterResult.error.message}`);

        const { data: updatedPick, error: updateError } = await supabaseAdmin.from("draft_picks")
          .update({ player_name: draftPlayer.name, player_pos: draftPlayer.pos, player_nfl_team: draftPlayer.nflTeam })
          .eq("id", input.pickId)
          .select("id, round, pick, overall, team_name, owner, player_name, player_pos, player_nfl_team, picked_at")
          .single();
        if (updateError || !updatedPick) throw new Error("Unable to update the draft pick.");

        const { error: queueCleanupError } = await supabaseAdmin.from("draft_queue").delete().ilike("player_name", draftPlayer.name);
        if (queueCleanupError) {
          console.error("Failed to remove newly-assigned player from team queues:", queueCleanupError);
        }

        return { pick: updatedPick, unchanged: false as const };
      }),
    commissionerFinalizeWeeklyResult: commissionerProcedure
      .input(z.object({ resultId: z.number().int().positive(), homeScore: z.number().finite().min(0).max(500), awayScore: z.number().finite().min(0).max(500) }))
      .mutation(async ({ input }) => {
        const { data: target, error: targetError } = await supabaseAdmin.from("weekly_results")
          .select("id, week, season").eq("id", input.resultId).single();
        if (targetError || !target) throw new Error("The selected weekly result was not found.");
        const { error: resultError } = await supabaseAdmin.from("weekly_results").update({
          home_score: input.homeScore,
          away_score: input.awayScore,
          is_final: true,
        }).eq("id", target.id);
        if (resultError) throw new Error("Unable to finalize the weekly result.");

        const [{ data: seasonResults, error: seasonResultsError }, { data: standings, error: standingsError }] = await Promise.all([
          supabaseAdmin.from("weekly_results").select("week, home_owner, away_owner, home_team_id, away_team_id, home_score, away_score, is_final").eq("season", target.season).eq("is_final", true).lte("week", REGULAR_SEASON_WEEKS).order("week"),
          supabaseAdmin.from("team_standings").select("team_id, wins, losses, ties, pts_for, pts_against, h2h_wins, h2h_losses, median_wins, median_losses, div_wins, div_losses, streak, division"),
        ]);
        if (seasonResultsError || standingsError || !standings) throw new Error("Result saved, but standings could not be recalculated.");
        const divisionByTeam = new Map(standings.map(standing => [standing.team_id, standing.division]));
        const recalculated = new Map(standings.map(standing => [standing.team_id, {
          wins: 0, losses: 0, ties: 0, pts_for: 0, pts_against: 0, h2h_wins: 0, h2h_losses: 0,
          median_wins: 0, median_losses: 0, div_wins: 0, div_losses: 0, streak: "",
        }]));
        const allSeasonResults = seasonResults ?? [];
        const resultsByWeek = new Map<number, typeof allSeasonResults>();
        for (const result of allSeasonResults) {
          const rows = resultsByWeek.get(result.week) ?? [];
          rows.push(result);
          resultsByWeek.set(result.week, rows);
        }
        const addOutcome = (teamId: string, ownScore: number, opponentScore: number, median: number, divisionGame: boolean) => {
          const row = recalculated.get(teamId);
          if (!row) return;
          row.pts_for += ownScore;
          row.pts_against += opponentScore;
          const h2hOutcome = ownScore > opponentScore ? "W" : ownScore < opponentScore ? "L" : "T";
          if (h2hOutcome === "W") {
            row.h2h_wins += 1; if (divisionGame) row.div_wins += 1;
            row.streak = row.streak.startsWith("W") ? `W${Number(row.streak.slice(1)) + 1}` : "W1";
          } else if (h2hOutcome === "L") {
            row.h2h_losses += 1; if (divisionGame) row.div_losses += 1;
            row.streak = row.streak.startsWith("L") ? `L${Number(row.streak.slice(1)) + 1}` : "L1";
          } else {
            row.ties += 1;
            row.streak = row.streak.startsWith("T") ? `T${Number(row.streak.slice(1)) + 1}` : "T1";
          }
          const beatMedian = ownScore > median;
          if (beatMedian) row.median_wins += 1;
          else row.median_losses += 1;
          const { winsDelta, lossesDelta } = weeklyRecordDelta(h2hOutcome, beatMedian);
          row.wins += winsDelta;
          row.losses += lossesDelta;
        };
        Array.from(resultsByWeek.values()).forEach(rows => {
          const scores: number[] = rows.flatMap(row => [Number(row.home_score), Number(row.away_score)]).sort((a: number, b: number) => a - b);
          const middle = Math.floor(scores.length / 2);
          const median = scores.length % 2 ? scores[middle] : (scores[middle - 1] + scores[middle]) / 2;
          rows.forEach(row => {
            const home = Number(row.home_score);
            const away = Number(row.away_score);
            const divisionGame = divisionByTeam.get(row.home_team_id) === divisionByTeam.get(row.away_team_id);
            addOutcome(row.home_team_id, home, away, median, divisionGame);
            addOutcome(row.away_team_id, away, home, median, divisionGame);
          });
        });
        const updates = await Promise.all(Array.from(recalculated.entries()).map(([teamId, values]) => supabaseAdmin.from("team_standings").update({
          ...values,
          streak: values.streak || "—",
        }).eq("team_id", teamId)));
        if (updates.some(update => update.error)) throw new Error("Result saved, but one or more standings rows could not be updated.");
        // No league median in the playoffs, and playoff weeks never count toward
        // the regular season record. A playoff result can still start the next
        // round, so set that up before returning.
        if (target.week > REGULAR_SEASON_WEEKS) {
          await ensurePlayoffRounds(target.season).catch(error => console.error("[commissionerFinalizeWeeklyResult] Playoff setup did not complete:", error));
          return { saved: true, median: null };
        }
        const targetWeekRows = resultsByWeek.get(target.week) ?? [];
        const targetScores: number[] = targetWeekRows.flatMap(row => [Number(row.home_score), Number(row.away_score)]).sort((a: number, b: number) => a - b);
        const targetMiddle = Math.floor(targetScores.length / 2);
        const median = targetScores.length % 2 ? targetScores[targetMiddle] : (targetScores[targetMiddle - 1] + targetScores[targetMiddle]) / 2;
        await supabaseAdmin.from("weekly_results").update({ league_median: median }).eq("season", target.season).eq("week", target.week);
        await ensurePlayoffRounds(target.season).catch(error => console.error("[commissionerFinalizeWeeklyResult] Playoff setup did not complete:", error));
        return { saved: true, median };
      }),
    submitManualTransaction: teamProcedure
      .input(z.object({
        targetTeamId: z.string().min(1).max(128),
        addPlayerName: z.string().min(1).max(128),
        addPlayerPos: z.string().min(1).max(8),
        addPlayerNflTeam: z.string().min(1).max(8),
        dropPlayerName: z.string().min(1).max(128),
        faab: z.number().int().min(0).max(10_000),
      }))
      .mutation(async ({ input, ctx }) => {
        if (!ctx.teamSession.isCommissioner && input.targetTeamId !== ctx.teamSession.teamId) {
          throw new Error("You may only submit a transaction for your own team.");
        }
        const transactionPlayer = findDraftUniversePlayer({
          name: input.addPlayerName,
          pos: input.addPlayerPos,
          nflTeam: input.addPlayerNflTeam,
        });
        if (!transactionPlayer) throw new Error("This player is not in the validated 2026 WRC player universe.");
        const { data: targetTeam, error: teamError } = await supabaseAdmin.from("teams")
          .select("id, team_name, owner, faab").eq("id", input.targetTeamId).single();
        if (teamError || !targetTeam) throw new Error("The selected team was not found.");
        const balance = Number(targetTeam.faab ?? 0);
        if (input.faab > balance) throw new Error(`FAAB bid exceeds the team’s available balance ($${balance}).`);
        const { data: addPlayer, error: addPlayerError } = await supabaseAdmin.from("players")
          .select("id, team_id").ilike("name", transactionPlayer.name).maybeSingle();
        if (addPlayerError) throw new Error("Unable to verify the added player.");
        if (addPlayer?.team_id) throw new Error("The selected player is already on a WRC roster.");
        const { data: dropPlayer, error: dropPlayerError } = await supabaseAdmin.from("players")
          .select("id").ilike("name", input.dropPlayerName).eq("team_id", targetTeam.id).maybeSingle();
        if (dropPlayerError) throw new Error("Unable to verify the drop player.");
        if (!dropPlayer) throw new Error("The selected drop player is not on this roster.");
        const { error: movesError } = await supabaseAdmin.from("roster_moves").insert([
          {
            move_type: "ADD",
            team_name: targetTeam.team_name,
            owner: targetTeam.owner,
            player_name: transactionPlayer.name,
            player_pos: transactionPlayer.pos,
            player_nfl_team: transactionPlayer.nflTeam,
            faab_spent: input.faab,
          },
          {
            move_type: "DROP",
            team_name: targetTeam.team_name,
            owner: targetTeam.owner,
            player_name: input.dropPlayerName,
            player_pos: "—",
            player_nfl_team: "FA",
            faab_spent: null,
          },
        ]);
        if (movesError) throw new Error("Unable to write the transaction history.");
        if (input.faab > 0) {
          const { error: faabError } = await supabaseAdmin.from("teams")
            .update({ faab: balance - input.faab }).eq("id", targetTeam.id);
          if (faabError) throw new Error("Transaction was recorded, but FAAB could not be deducted.");
        }
        const addResult = addPlayer
          ? await supabaseAdmin.from("players").update({
              team_id: targetTeam.id,
              acquisition: "FA",
              draft_round: null,
              draft_pick: null,
            }).eq("id", addPlayer.id)
          : await supabaseAdmin.from("players").insert({
              id: makePlayerId(targetTeam.id, transactionPlayer.name),
              team_id: targetTeam.id,
              name: transactionPlayer.name,
              position: transactionPlayer.pos,
              nfl_team: transactionPlayer.nflTeam,
              acquisition: "FA",
              draft_round: null,
              draft_pick: null,
              status: "active",
              season_fpts: 0,
              fpg: 0,
              bye_week: transactionPlayer.bye ?? 0,
              stats: {},
              is_starter: false,
            });
        if (addResult.error) throw new Error("Transaction was recorded, but the added player could not be assigned.");
        const { error: dropAssignmentError } = await supabaseAdmin.from("players")
          .update({ team_id: null, acquisition: "FA", draft_round: null, draft_pick: null, dropped_at: new Date().toISOString() })
          .eq("id", dropPlayer.id)
          .eq("team_id", targetTeam.id);
        if (dropAssignmentError) throw new Error("Transaction was recorded, but the dropped player could not be released.");
        return { submitted: true, teamName: targetTeam.team_name, remainingFaab: balance - input.faab };
      }),
    teamSettings: teamProcedure.query(async ({ ctx }) => {
      const { data, error } = await supabaseAdmin.from("teams")
        .select("logo_url, theme_song_url, phone_number, sms_trade_notifications")
        .eq("id", ctx.teamSession.teamId)
        .single();
      if (error || !data) throw new Error("Unable to load team settings.");
      // Read on its own so Settings still loads if this column is ever missing
      // (i.e. before supabase_league_trade_alerts.sql has run), in which case
      // the toggle reads as on -- matching the column's own default. A failure
      // for any OTHER reason is logged rather than silently shown as on, so a
      // real fault is not mistaken for a setup step.
      const { data: alertRow, error: alertError } = await supabaseAdmin.from("teams")
        .select("sms_league_trade_alerts")
        .eq("id", ctx.teamSession.teamId)
        .single();
      if (alertError && !isMissingAlertColumnError(alertError)) {
        console.error("[teamSettings] league trade alert preference unreadable:", alertError.message);
      }
      return {
        smsLeagueTradeAlerts: (alertRow as { sms_league_trade_alerts?: boolean | null } | null)?.sms_league_trade_alerts !== false,
        logoUrl: data.logo_url ?? null,
        themeSongUrl: data.theme_song_url ?? null,
        phoneNumber: data.phone_number ?? null,
        smsTradeNotifications: data.sms_trade_notifications ?? false,
      };
    }),
    updatePhoneSettings: teamProcedure
      .input(z.object({
        phoneNumber: z.string().max(20).nullable(),
        smsTradeNotifications: z.boolean(),
      }))
      .mutation(async ({ input, ctx }) => {
        // A phone number is required to enable notifications -- can't opt
        // in with nothing to text.
        if (input.smsTradeNotifications && !input.phoneNumber) {
          throw new Error("Add a phone number before turning on text notifications.");
        }
        const { error } = await supabaseAdmin.from("teams")
          .update({ phone_number: input.phoneNumber, sms_trade_notifications: input.smsTradeNotifications })
          .eq("id", ctx.teamSession.teamId);
        if (error) throw new Error("Unable to save phone settings.");
        return { ok: true };
      }),
    updateLeagueTradeAlerts: teamProcedure
      .input(z.object({ enabled: z.boolean() }))
      .mutation(async ({ input, ctx }) => {
        const { error } = await supabaseAdmin.from("teams")
          .update({ sms_league_trade_alerts: input.enabled })
          .eq("id", ctx.teamSession.teamId);
        // Until the migration has run this column does not exist, so every
        // attempt to switch the toggle off fails; say that rather than
        // "Unable to save", which reads like a fault.
        if (error) throw new Error(leagueAlertSaveErrorMessage(error));
        return { enabled: input.enabled };
      }),
    sendTestSms: teamProcedure.mutation(async ({ ctx }) => {
      const { data, error } = await supabaseAdmin.from("teams")
        .select("phone_number")
        .eq("id", ctx.teamSession.teamId)
        .single();
      if (error || !data) throw new Error("Unable to load your phone number.");
      if (!data.phone_number) throw new Error("Save a phone number first.");
      const result = await sendSms(data.phone_number, "🏈 WRC Fantasy: this is a test text. If you got this, trade notifications are working!");
      if (!result.sent) throw new Error(`Text didn't send (${result.reason ?? "unknown reason"}). Double check TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN/TWILIO_FROM_NUMBER in Vercel.`);
      return { ok: true };
    }),
    publicTeams: publicProcedure.query(async () => {
      const teams = await listPublicLeagueTeams();
      const { data: logos } = await supabaseAdmin.from("teams").select("id, logo_url");
      const logoByTeamId = new Map((logos ?? []).map(row => [row.id, row.logo_url ?? null]));
      return teams.map(team => ({
        id: team.id,
        name: team.name,
        owner: team.owner,
        division: team.division,
        // Remaining FAAB. listPublicLeagueTeams already reads this column and
        // redactLeagueTeam already normalizes it, so carrying it through here
        // widens nothing on the database side -- it only stops dropping a
        // field this endpoint already had in hand.
        faab: team.faab,
        wins: team.wins,
        losses: team.losses,
        ties: team.ties,
        points_for: team.points_for,
        points_against: team.points_against,
        logo_url: logoByTeamId.get(team.id) ?? null,
      }));
    }),
    rosteredPlayers: publicProcedure.query(async () => {
      const { data, error } = await supabaseAdmin.from("players")
        .select("name, team_id, teams(name)")
        .not("team_id", "is", null);
      if (error) throw new Error("Unable to load rostered player data.");
      return (data ?? []).map(row => ({ name: row.name, teamId: row.team_id, teamName: (row.teams as { name?: string | null } | null)?.name ?? null }));
    }),
    recentlyDroppedPlayers: publicProcedure.query(async () => {
      // Only free agents (team_id null) with a dropped_at in the last 7
      // days are relevant -- well past the max ~5-day restriction window
      // (see freeAgentCutRestriction.ts), so this stays a small result
      // set even though most players never have a recent dropped_at at
      // all. Used to show "not eligible yet" on the Free Agents page.
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const { data, error } = await supabaseAdmin.from("players")
        .select("name, dropped_at")
        .is("team_id", null)
        .gte("dropped_at", sevenDaysAgo);
      if (error) throw new Error("Unable to load recently dropped player data.");
      return (data ?? []).map(row => ({ name: row.name, droppedAt: row.dropped_at as string }));
    }),
    nflTeamAssignments: publicProcedure.query(async () => {
      // Live override on top of currentDraftPlayerUniverse2026.ts's static
      // nflTeam field, refreshed daily by /api/scheduled/nfl-team-refresh.
      // Keyed by sourcePlayerId so the client can merge it into the static
      // pool without needing a full pool regeneration or redeploy whenever
      // a trade, signing, or release happens mid-season.
      //
      // Paginated explicitly: Supabase/PostgREST caps a single select at
      // 1000 rows by default, and this table has ~1900+ rows (every NFL
      // roster spot, not just fantasy-relevant positions). Without this,
      // only the first 1000 rows (in whatever order Postgres happens to
      // return them) ever came back -- confirmed directly, Kayshon Boutte's
      // row simply wasn't in that first batch, so his trade to Houston
      // never actually reached the client despite the refresh itself
      // having correctly written all 1869 rows to the table.
      const PAGE_SIZE = 1000;
      const allRows: { source_player_id: string; nfl_team: string; bye_week: number | null }[] = [];
      for (let from = 0; ; from += PAGE_SIZE) {
        const { data, error } = await supabaseAdmin.from("nfl_team_assignments")
          .select("source_player_id, nfl_team, bye_week")
          .range(from, from + PAGE_SIZE - 1);
        if (error) throw new Error("Unable to load NFL team assignments.");
        if (!data || data.length === 0) break;
        allRows.push(...data);
        if (data.length < PAGE_SIZE) break;
      }
      return allRows.map(row => ({
        sourcePlayerId: row.source_player_id,
        nflTeam: row.nfl_team,
        byeWeek: row.bye_week,
      }));
    }),
    playerOwnership: publicProcedure
      .input(z.object({ playerName: z.string().min(1).max(128) }))
      .query(async ({ input }) => {
        const { data, error } = await supabaseAdmin.from("players")
          .select("id, team_id, acquisition, draft_round, teams(name, owner)")
          .ilike("name", input.playerName)
          .limit(1)
          .maybeSingle();
        if (error) throw new Error("Unable to load player ownership.");
        let row: typeof data = data;
        if (!row) {
          // No exact-name match: a defense can be stored as "Green Bay Packers"
          // while the page asks for "GB Packers" (and likewise suffix/nickname
          // variants). Fall back to the shared normalizer over rostered rows.
          // Only runs on a miss, and only ever for one player at a time --
          // playerOwnership has a single caller, the player card, with a 60s
          // staleTime -- so the scan is a few hundred rostered rows, not a hot
          // path.
          const { data: rostered, error: rosteredError } = await supabaseAdmin.from("players")
            .select("id, name, team_id, acquisition, draft_round, teams(name, owner)")
            .not("team_id", "is", null);
          if (rosteredError) throw new Error("Unable to load player ownership.");
          const wanted = normalizePlayerName(input.playerName);
          row = (rostered ?? []).find(candidate => normalizePlayerName(String(candidate.name ?? "")) === wanted) ?? null;
        }
        return row ? {
          playerId: row.id,
          teamId: row.team_id,
          acquisition: row.acquisition,
          draftRound: row.draft_round,
          teamName: (row.teams as { name?: string | null } | null)?.name ?? null,
          owner: (row.teams as { owner?: string | null } | null)?.owner ?? null,
        } : null;
      }),
    commissionerProtectionsOverview: commissionerProcedure.query(async () => {
      const [{ data: teams, error: teamsError }, { data: protections, error: protectionsError }] = await Promise.all([
        supabaseAdmin.from("teams").select("id, name, owner").order("name"),
        supabaseAdmin.from("protections").select("team_id, player_id, tier, forfeited_round, submitted, players(name)"),
      ]);
      if (teamsError || protectionsError) throw new Error("Unable to load protection overview.");
      return { teams: teams ?? [], protections: protections ?? [] };
    }),
    allProtections: publicProcedure.query(async () => {
      const { data, error } = await supabaseAdmin
        .from("protections")
        .select("team_id, player_id, forfeited_round, players(name, position, nfl_team)");
      if (error) throw new Error("Unable to load protections.");
      return data ?? [];
    }),
    commissionerReleaseUnprotectedPlayers: commissionerProcedure.mutation(async () => {
      if (!isProtectionDeadlinePassed()) {
        throw new Error("The protection deadline hasn't passed yet — releasing now would cut protected players before selections lock.");
      }
      return releaseUnprotectedPlayers();
    }),
    changeTeamPin: teamProcedure
      .input(z.object({ currentPin: z.string().min(1).max(12), newPin: z.string().min(6).max(12) }))
      .mutation(async ({ input, ctx }) => {
        const verified = await verifyLeagueTeamPin(ctx.teamSession.teamId, input.currentPin);
        if (!verified) throw new Error("Current PIN is incorrect.");
        assertStrongLeaguePin(input.newPin);
        const { error } = await supabaseAdmin.from("teams").update({ pin: input.newPin, pin_hash: input.newPin }).eq("id", ctx.teamSession.teamId);
        if (error) throw new Error("Unable to save the new PIN.");
        return { updated: true };
      }),
    commissionerTeamDirectory: commissionerProcedure.query(async () => {
      const { data, error } = await supabaseAdmin.from("teams").select("id, name, owner, theme_song_url, phone_number, sms_trade_notifications").order("name");
      if (error) throw new Error("Unable to load the team directory.");
      return data ?? [];
    }),
    commissionerSetTeamPin: commissionerProcedure
      .input(z.object({ teamId: z.string().min(1).max(128), newPin: z.string().min(6).max(12) }))
      .mutation(async ({ input }) => {
        assertStrongLeaguePin(input.newPin);
        const { data, error } = await supabaseAdmin.from("teams")
          .update({ pin: input.newPin, pin_hash: input.newPin })
          .eq("id", input.teamId)
          .select("name")
          .single();
        if (error || !data) throw new Error("Unable to reset the selected team PIN.");
        return { updated: true, teamName: data.name };
      }),
    commissionerSetTeamPhone: commissionerProcedure
      .input(z.object({
        teamId: z.string().min(1).max(128),
        phoneNumber: z.string().max(20).nullable(),
        smsTradeNotifications: z.boolean(),
      }))
      .mutation(async ({ input }) => {
        if (input.smsTradeNotifications && !input.phoneNumber) {
          throw new Error("A phone number is required before turning on text notifications.");
        }
        const { data, error } = await supabaseAdmin.from("teams")
          .update({ phone_number: input.phoneNumber, sms_trade_notifications: input.smsTradeNotifications })
          .eq("id", input.teamId)
          .select("name")
          .single();
        if (error || !data) throw new Error("Unable to update the selected team's phone settings.");
        return { updated: true, teamName: data.name };
      }),
    createTeamMediaUploadUrl: teamProcedure
      .input(z.object({
        kind: z.enum(["logo", "theme"]),
        fileName: z.string().min(1).max(160),
        contentType: z.string().min(1).max(100),
        fileSizeBytes: z.number().int().min(1),
      }))
      .mutation(async ({ input, ctx }) => {
        const mediaRules = getMediaRules(input.kind);
        if (!mediaRules.allowed.has(input.contentType)) throw new Error("This file type is not supported.");
        if (input.fileSizeBytes > mediaRules.maxBytes) throw new Error(`File must be under ${mediaRules.maxBytes / (1024 * 1024)}MB.`);
        const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
        const { path, token, publicUrl } = await createTeamMediaSignedUploadUrl(`teams/${ctx.teamSession.teamId}/${mediaRules.folder}/${Date.now()}-${safeName}`);
        return { path, token, publicUrl, bucket: TEAM_MEDIA_BUCKET_NAME };
      }),
    attachTeamMedia: teamProcedure
      .input(z.object({ kind: z.enum(["logo", "theme"]), url: z.string().url().max(500) }))
      .mutation(async ({ input, ctx }) => {
        const mediaRules = getMediaRules(input.kind);
        if (!input.url.includes(`/${TEAM_MEDIA_BUCKET_NAME}/teams/${ctx.teamSession.teamId}/${mediaRules.folder}/`)) {
          throw new Error("Invalid upload reference.");
        }
        const { error } = await supabaseAdmin.from("teams").update({ [mediaRules.column]: input.url }).eq("id", ctx.teamSession.teamId);
        if (error) throw new Error("Upload succeeded, but team settings could not be saved.");
        return { url: input.url };
      }),
    removeTeamMedia: teamProcedure
      .input(z.object({ kind: z.enum(["logo", "theme"]) }))
      .mutation(async ({ input, ctx }) => {
        const column = input.kind === "logo" ? "logo_url" : "theme_song_url";
        const { error } = await supabaseAdmin.from("teams").update({ [column]: null }).eq("id", ctx.teamSession.teamId);
        if (error) throw new Error("Unable to remove team media.");
        return { removed: true };
      }),
    // Commissioner variants of the above -- lets the commissioner upload or
    // remove a theme song (or logo) on behalf of any team, e.g. helping an
    // owner who isn't able to do it themselves before a live draft.
    commissionerCreateTeamMediaUploadUrl: commissionerProcedure
      .input(z.object({
        teamId: z.string().min(1).max(128),
        kind: z.enum(["logo", "theme"]),
        fileName: z.string().min(1).max(160),
        contentType: z.string().min(1).max(100),
        fileSizeBytes: z.number().int().min(1),
      }))
      .mutation(async ({ input }) => {
        const mediaRules = getMediaRules(input.kind);
        if (!mediaRules.allowed.has(input.contentType)) throw new Error("This file type is not supported.");
        if (input.fileSizeBytes > mediaRules.maxBytes) throw new Error(`File must be under ${mediaRules.maxBytes / (1024 * 1024)}MB.`);
        const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
        const { path, token, publicUrl } = await createTeamMediaSignedUploadUrl(`teams/${input.teamId}/${mediaRules.folder}/${Date.now()}-${safeName}`);
        return { path, token, publicUrl, bucket: TEAM_MEDIA_BUCKET_NAME };
      }),
    commissionerAttachTeamMedia: commissionerProcedure
      .input(z.object({ teamId: z.string().min(1).max(128), kind: z.enum(["logo", "theme"]), url: z.string().url().max(500) }))
      .mutation(async ({ input }) => {
        const mediaRules = getMediaRules(input.kind);
        if (!input.url.includes(`/${TEAM_MEDIA_BUCKET_NAME}/teams/${input.teamId}/${mediaRules.folder}/`)) {
          throw new Error("Invalid upload reference.");
        }
        const { error } = await supabaseAdmin.from("teams").update({ [mediaRules.column]: input.url }).eq("id", input.teamId);
        if (error) throw new Error("Upload succeeded, but team settings could not be saved.");
        return { url: input.url };
      }),
    commissionerRemoveTeamMedia: commissionerProcedure
      .input(z.object({ teamId: z.string().min(1).max(128), kind: z.enum(["logo", "theme"]) }))
      .mutation(async ({ input }) => {
        const column = input.kind === "logo" ? "logo_url" : "theme_song_url";
        const { error } = await supabaseAdmin.from("teams").update({ [column]: null }).eq("id", input.teamId);
        if (error) throw new Error("Unable to remove team media.");
        return { removed: true };
      }),
    // Commissioner-only: re-finalizing a week recomputes every team's official
    // score and rewrites the standings, so it is not an ordinary owner action.
    // The scheduled job doesn't come through here -- it calls
    // finalizeWeeklyResultsFromTank directly (scheduledWeeklyResultsFinalize.ts),
    // gated by CRON_SECRET -- and nothing in the client calls this procedure.
    finalizeWeeklyResultsFromTank: commissionerProcedure
      .input(z.object({ week: z.number().int().min(1).max(22), season: z.number().int().min(2020).max(2100) }))
      .mutation(async ({ input }) => finalizeWeeklyResultsFromTank(input.week, input.season)),
    commissionerSaveMoneyOwed: commissionerProcedure
      .input(z.object({ updates: z.array(z.object({ id: z.string().min(1).max(128), name: z.string().min(1).max(80), owed: z.number().finite().min(0).max(100_000) })).min(1).max(50) }))
      .mutation(async ({ input }) => {
        const { error } = await supabaseAdmin.from("money_owed").upsert(input.updates, { onConflict: "id" });
        if (error) throw new Error("Unable to save money owed.");
        return { saved: input.updates.length };
      }),
  }),

  fantasyPros: router({
    news: publicProcedure
      .input(z.object({ limit: z.number().int().min(1).max(100).optional(), fpid: z.number().int().positive().optional(), feedVersion: z.number().int().optional() }).optional())
      .query(async ({ input }) => {
        const news = await getFantasyProsNews(input?.limit ?? 100, input?.fpid);
        if (input?.fpid) return news;
        // Raw news items carry a player_id but no name or position; those are
        // attached from the ranks by id. Use the CURRENT week's ranks, which
        // the fetcher keeps fresh -- the old hardcoded week 1 stopped being
        // refreshed once the season moved on, so enrichment silently returned
        // nothing, which both blanked current-feed matching and froze the
        // archive (only position-tagged items are eligible to archive).
        const enrichWeek = getLineupDefaultWeek() || 1;
        const rankGroups = await Promise.all(["QB", "RB", "WR", "TE", "K"].map(position => getFantasyProsRanks(position, enrichWeek)));
        const current = attachFantasyProsPlayerNames(news, rankGroups.flat());
        const [archived] = await Promise.all([
          getArchivedFantasyProsNews(),
          archiveFantasyProsNews(current).catch(error => console.warn("[FantasyPros archive] Current-feed archive failed:", error)),
        ]);
        return mergeFantasyProsNews(current, archived);
      }),
    rosterNews: publicProcedure
      .input(z.object({
        players: z.array(z.object({ name: z.string().min(1), pos: z.string().optional() })).min(1).max(30),
        feedVersion: z.literal(2).optional(),
      }))
      .query(async ({ input }) => {
        const rosterKeys = new Set(input.players.map(player => normalizePlayerKey(player.name)));
        const positions = Array.from(new Set(input.players.map(player => player.pos).filter((pos): pos is "QB" | "RB" | "WR" | "TE" | "K" | "DST" => ["QB", "RB", "WR", "TE", "K", "DST"].includes(pos ?? ""))));
        // Enrich from the CURRENT week's ranks (fresh), not a hardcoded week 1
        // that stops being refreshed once the season moves on. Stale/absent
        // week-1 ranks meant news items -- which carry only a player_id, no
        // name -- never got a name to match the roster on, so this panel fell
        // back to the (also-frozen) archive alone.
        const enrichWeek = getLineupDefaultWeek() || 1;
        const [leagueNews, ...rankGroups] = await Promise.all([
          // Full cached feed, not the top-100 league-wide slice: a rostered
          // player's item must not be dropped just because it sits below the
          // 100 newest items league-wide before the roster filter runs.
          getAllCachedFantasyProsNews(),
          ...positions.map(position => getFantasyProsRanks(position, enrichWeek)),
        ]);
        // Both calls above are now pure fantasypros_cache reads (see
        // fantasypros.ts) -- this procedure makes zero calls to
        // FantasyPros itself.
        //
        // A news item's own playerName can be blank or spelled differently
        // from the roster's stored name (see fantasyprosNewsNames.ts), so
        // enrich each item's name from the (already-cached) rankings, and
        // also keep each roster player's FantasyPros id to catch items
        // whose name still doesn't match.
        const current = attachFantasyProsPlayerNames(leagueNews, rankGroups.flat());
        const myRosterIds = new Set(
          rankGroups.flat()
            .filter(rank => rosterKeys.has(normalizePlayerKey(rank.name)))
            .map(rank => rank.playerId),
        );
        // The live FantasyPros feed only ever returns its most recent ~100
        // items league-wide, so a rostered player's news falls off the
        // window during a busy news cycle and this panel would show almost
        // nothing (exactly what happened -- one Tank01 item on a Friday).
        // Merge in the 30-day rolling archive, the same one the general
        // fantasyPros.news feed uses, so each rostered player keeps at
        // least daily-granularity coverage for 30 days. Archiving the
        // current feed here is fire-and-forget -- keeps the archive fresh
        // even for an owner who only ever opens this panel, and a failure
        // must not break the live response.
        const [archived] = await Promise.all([
          getArchivedFantasyProsNews(),
          archiveFantasyProsNews(current).catch(error => console.warn("[FantasyPros archive] rosterNews archive failed:", error)),
        ]);
        // mergeFantasyProsNews already dedupes by a stable key and sorts
        // newest-first, so this just needs to keep the roster's items.
        return mergeFantasyProsNews(current, archived).filter(item =>
          rosterKeys.has(normalizePlayerKey(item.playerName)) || (item.playerId != null && myRosterIds.has(item.playerId)),
        );
      }),
    injuries: publicProcedure
      .input(z.object({ year: z.number().int(), week: z.number().int().min(0).max(18) }))
      .query(({ input }) => getFantasyProsInjuries(input.year, input.week)),
    ranks: publicProcedure
      .input(z.object({ position: z.enum(["ALL", "QB", "RB", "WR", "TE", "K", "DST", "OP"]), week: z.number().int().min(0).max(18) }))
      .query(({ input }) => getFantasyProsRanks(input.position, input.week)),
    projections: publicProcedure
      .input(z.object({ position: z.enum(["QB", "RB", "WR", "TE", "K", "DST", "OP"]), week: z.number().int().min(0).max(18) }))
      .query(({ input }) => getFantasyProsProjections(input.position, input.week)),
  }),
});

export type AppRouter = typeof appRouter;
