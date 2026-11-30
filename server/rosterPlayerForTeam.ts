import { supabaseAdmin } from "./supabaseAdmin";
import { normalizePlayerName } from "../shared/playerNameMatch";

export interface PlayersRow {
  id: string;
  team_id: string | null;
  name: string;
  dropped_at: string | null;
  /** Used only to break a tie between rows that normalize to the same name. */
  created_at?: string | null;
}

/**
 * Deterministic players.id for a newly rostered free agent, matching the
 * convention the open-waiver add path has always used
 * (e.g. "keith-devaughn-vele").
 */
export function makePlayerId(teamId: string, playerName: string): string {
  const teamSlug = teamId.replace(/^team-/, "");
  const nameSlug = playerName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `${teamSlug}-${nameSlug}`;
}

/**
 * Ranks two players rows that normalize to the SAME name, best first.
 *
 * A rostered row always beats an unrostered one, and among equals the most
 * recently created wins. Both halves matter:
 *
 *  - The league has real duplicates. The 49ers defense has two rows --
 *    "San Francisco 49ers" (created 2026-08-04, Jason's, dropped 2026-10-15)
 *    and "SF 49ers" (created 2026-10-18, Dan's, current) -- because a pickup
 *    creates a new row named from the draft pool rather than reusing the
 *    dropped one, and the pool's D/ST names were shortened between those
 *    dates. Both normalize to "sf49ers".
 *  - Reading the stale one is not cosmetic. findPlayerRowByName feeds the FAAB
 *    award's `playerAlreadyRostered` check and the bid-validation path: resolve
 *    to the orphan, whose team_id is null, and a defense another team is
 *    currently holding looks like a free agent. The bid is awarded, the orphan
 *    row gets the team_id, and two rows then claim one defense -- with the
 *    "already on another WRC roster" guard bypassed.
 *
 * Preferring the rostered row makes ownership the answer rather than whichever
 * row the database happened to return first.
 */
function compareRowPreference(a: PlayersRow, b: PlayersRow): number {
  const rostered = Number(Boolean(b.team_id)) - Number(Boolean(a.team_id));
  if (rostered !== 0) return rostered;
  const created = String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""));
  if (created !== 0) return created;
  // Last resort, so the answer never depends on input order at all.
  return String(a.id).localeCompare(String(b.id));
}

/**
 * Finds the players row for a name using the league-wide normalizer, so
 * "TB Buccaneers" finds "Tampa Bay Buccaneers", "Deebo Samuel Sr." finds
 * "Deebo Samuel", and a stray line break or double space in a stored name
 * doesn't cause a miss. Only rows already held in `rows` are searched, so
 * callers fetch once and reuse across a batch.
 *
 * Where several rows normalize alike, the rostered one wins and the newest
 * breaks any remaining tie -- see compareRowPreference. This does NOT rely on
 * loadPlayerRows having ordered them: callers assemble row lists of their own,
 * so the preference is applied here too rather than trusted from upstream.
 */
export function findPlayerRowByName(rows: PlayersRow[], name: string): PlayersRow | null {
  const target = normalizePlayerName(name);
  let best: PlayersRow | null = null;
  for (const row of rows) {
    if (normalizePlayerName(row.name) !== target) continue;
    if (!best || compareRowPreference(row, best) < 0) best = row;
  }
  return best;
}

/**
 * Whether ANY players row matching this name is currently on a roster.
 *
 * Deliberately not "does the preferred row have a team_id": with duplicate rows
 * for one player, the question a free-agent add or a FAAB bid is really asking
 * is whether anybody holds him, and one orphaned unrostered row must not make a
 * held player look available. Shared by the bid-validation guard and the award
 * planner so the two cannot drift apart.
 */
export function isPlayerRosteredByName(rows: PlayersRow[], name: string): boolean {
  const target = normalizePlayerName(name);
  return rows.some(row => normalizePlayerName(row.name) === target && Boolean(row.team_id));
}

/**
 * Every players row, ordered so that a rostered row precedes an unrostered one
 * and newer precedes older. The ORDER BY is explicit because the result was
 * otherwise whatever physical order Postgres returned, which changes whenever a
 * row is updated -- the 49ers orphan's tuple already moved once when it was
 * dropped. Callers that take the first match must not be at the mercy of that.
 */
export async function loadPlayerRows(): Promise<PlayersRow[]> {
  const { data, error } = await supabaseAdmin.from("players")
    .select("id, team_id, name, dropped_at, created_at")
    .order("team_id", { ascending: true, nullsFirst: false })
    .order("created_at", { ascending: false })
    .order("id", { ascending: true });
  if (error) throw new Error(`Unable to load players: ${error.message}`);
  return (data ?? []) as PlayersRow[];
}

/**
 * Puts a won/added free agent onto a team's roster in the players table,
 * creating the row if the player has never been rostered in WRC before.
 *
 * Why this exists: the FAAB award previously did
 *   UPDATE players SET team_id = ... WHERE name = <bid's player_name>
 * which silently matched zero rows for anyone with no players row (only
 * drafted or previously rostered players have one; the free agent list
 * comes from the static NFL player file) and for any DST whose stored
 * name differed from the bid's ("Tampa Bay Buccaneers" vs "TB Buccaneers").
 * The winner was charged and their drop processed, but the player never
 * landed on the roster. Sep 17, 2026: Vele, Deebo Samuel and the
 * Buccaneers all hit this.
 *
 * Returns the players.id now holding the player.
 */
export async function rosterPlayerForTeam(
  rows: PlayersRow[],
  teamId: string,
  player: { name: string; position: string; nflTeam: string },
  acquisition = "FA",
): Promise<string> {
  const existing = findPlayerRowByName(rows, player.name);
  if (existing) {
    if (existing.team_id === teamId) return existing.id;
    if (existing.team_id) throw new Error(`${player.name} is already on another WRC roster.`);
    // players rows are reused, so a free-agent add has to clear the
    // draft_round/draft_pick left over from when this player was last drafted
    // -- otherwise anything reading draft_round still reads him as that draft
    // pick. A caller passing a draft acquisition sets its own round, so leave
    // those columns alone for it.
    const claimFields = acquisition === "FA"
      ? { team_id: teamId, acquisition, draft_round: null, draft_pick: null }
      : { team_id: teamId, acquisition };
    const { data: claimed, error } = await supabaseAdmin
      .from("players")
      .update(claimFields)
      .eq("id", existing.id)
      .is("team_id", null)
      .select("id");
    if (error) throw new Error(`Unable to add ${player.name} to the roster: ${error.message}`);
    if (!claimed || claimed.length === 0) throw new Error(`${player.name} was just taken by another team.`);
    existing.team_id = teamId;
    return existing.id;
  }

  const id = makePlayerId(teamId, player.name);
  const { error } = await supabaseAdmin.from("players").insert({
    id,
    team_id: teamId,
    name: player.name,
    position: player.position,
    nfl_team: player.nflTeam,
    acquisition,
  });
  if (error) throw new Error(`Unable to add ${player.name} to the roster: ${error.message}`);
  rows.push({ id, team_id: teamId, name: player.name, dropped_at: null });
  return id;
}
