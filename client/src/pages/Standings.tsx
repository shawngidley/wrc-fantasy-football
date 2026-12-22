/**
 * WRC Fantasy Football - Standings Page
 * Background: Field turf
 * Layout (top to bottom):
 *   1. Weekly Matchup widget (logged-in owner vs opponent + league median)
 *   2. Division standings tables (compact, mobile-first: W-L, GB, FPts)
 *   3. Injury report for logged-in owner's players
 *   4. Player news for logged-in owner's players
 */
import { useState, useEffect, useCallback, useMemo } from "react";
import Navigation from "@/components/Navigation";
import TradeDeadlineCountdown from "@/components/TradeDeadlineCountdown";
import { useAuth } from "@/contexts/AuthContext";
import { TrendingUp, TrendingDown, AlertTriangle, Newspaper, RefreshCw, ChevronDown } from "lucide-react";
import { PlayerNewsRow, type PlayerNewsItem } from "@/components/PlayerNewsRow";
import { supabase } from "@/lib/supabase";
import { SCHEDULE_2026, OWNER_TO_TEAM, getLineupDefaultWeek } from "@/lib/scheduleData2026";
import { isPlayoffWeek } from "@/lib/playoffPicture";
import { usePlayoffBadges } from "@/hooks/usePlayoffBadges";
import { shouldShowAroundTheLeague } from "@/lib/aroundTheLeaguePanel";
import { CLINCH_LETTER_MEANING, type ClinchLetter, type PlayoffBadge } from "@/lib/standingsBadges";
import { Link } from "wouter";
import { TEAM_NAME_TO_ID } from "@/pages/Lineup";
import TeamLogo from "@/components/TeamLogo";
import { trpc } from "@/lib/trpc";
import { getRosterBriefingPreview } from "@/lib/rosterBriefing";
import { mapRosterNewsForDisplay } from "@/lib/rosterNewsMapping";
import { fetchTank01News } from "@/hooks/useNFLNews";
import { useDraftPlayerUniverse } from "@/hooks/useDraftPlayerUniverse";
import { useOwnerMatchupScore } from "@/hooks/useOwnerMatchupScore";
import { useLeagueWeekMedian } from "@/hooks/useLeagueWeekMedian";
import { formatPlayChance } from "@/lib/playProbability";

const normalizeRosterName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

// ── Types ────────────────────────────────────────────────────────────────────

type TeamRow = {
  rank: number;
  team: string;
  owner: string;
  w: number;
  l: number;
  h2hW: number;
  h2hL: number;
  medW: number;
  medL: number;
  divW: number;
  divL: number;
  pf: number;
  pa: number;
  streak: string;
};

interface ESPNArticle {
  headline: string;
  description?: string;
  published: string;
  links?: { web?: { href?: string } };
  images?: { url: string }[];
  categories?: { description: string; type?: string; athleteId?: number }[];
  type?: string;
}

// Extract ESPN athlete ID from article categories for headshot URL
function getAthleteId(categories?: { type?: string; athleteId?: number }[]): number | undefined {
  return (categories ?? []).find(c => c.type === "athlete" && c.athleteId)?.athleteId;
}

// ── Standings helpers ────────────────────────────────────────────────────────

type DbStanding = {
  team_id: string;
  team_name: string;
  owner: string;
  division: string;
  wins: number;
  losses: number;
  ties: number;
  pts_for: number;
  pts_against: number;
  h2h_wins: number;
  h2h_losses: number;
  median_wins: number;
  median_losses: number;
  div_wins: number;
  div_losses: number;
  streak: string;
};

function buildDivisionsFromDb(rows: DbStanding[]): { name: string; teams: TeamRow[] }[] {
  const divNames = ["East", "Central", "West"] as const;
  return divNames.map(div => {
    const divTeams = rows
      .filter(t => t.division === div)
      .sort((a, b) => (b.wins - a.wins) || (b.pts_for - a.pts_for));
    return {
      name: `${div} Division`,
      teams: divTeams.map((t, i) => ({
        rank: i + 1,
        team: t.team_name,
        owner: t.owner,
        w: t.wins,
        l: t.losses,
        h2hW: t.h2h_wins,
        h2hL: t.h2h_losses,
        medW: t.median_wins,
        medL: t.median_losses,
        divW: t.div_wins,
        divL: t.div_losses,
        pf: t.pts_for,
        pa: t.pts_against,
        streak: t.streak || "—",
      })),
    };
  });
}

function gamesBack(leaderW: number, leaderL: number, teamW: number, teamL: number): string {
  const gb = ((leaderW - teamW) + (teamL - leaderL)) / 2;
  if (gb === 0) return "—";
  return gb % 1 === 0 ? gb.toFixed(0) : gb.toFixed(1);
}

const LETTER_COLORS: Record<ClinchLetter, string> = {
  z: "oklch(0.5 0.15 80)",
  b: "oklch(0.42 0.13 240)",
  y: "oklch(0.36 0.14 150)",
  x: "oklch(0.45 0.1 150)",
};

/** NFL style clinch letter, shown as plain bold text in front of the team name. Nothing for a team without one. */
function PlayoffLetter({ badge }: { badge: PlayoffBadge | undefined }) {
  if (!badge || !badge.letter) return null;
  return (
    <span
      title={CLINCH_LETTER_MEANING[badge.letter]}
      aria-label={CLINCH_LETTER_MEANING[badge.letter]}
      style={{ fontFamily: "Barlow Condensed, sans-serif", fontWeight: 800, fontSize: "0.9rem", lineHeight: 1, color: LETTER_COLORS[badge.letter], marginRight: 4, textDecoration: "none", display: "inline-block" }}
    >
      {badge.letter}
    </span>
  );
}

/** Trophy for the league champion, shown after the team name. */
function PlayoffTrophy({ badge }: { badge: PlayoffBadge | undefined }) {
  if (!badge || !badge.champion) return null;
  return <span title="League champion" aria-label="League champion" style={{ fontSize: "0.8rem", lineHeight: 1, marginLeft: 4 }}>&#127942;</span>;
}

function PlayoffBadgeLegend({ badges }: { badges: Map<string, PlayoffBadge> }) {
  const used = new Set<ClinchLetter>();
  let champion = false;
  badges.forEach(b => { if (b.letter) used.add(b.letter); if (b.champion) champion = true; });
  if (used.size === 0 && !champion) return null;
  const order: ClinchLetter[] = ["z", "b", "y", "x"];
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: "0.35rem 0.9rem", justifyContent: "center", fontSize: "0.7rem", color: "rgba(255,255,255,0.85)", margin: "0.25rem 0 1.1rem", fontFamily: "Barlow Condensed, sans-serif" }}>
      {order.filter(l => used.has(l)).map(l => (
        <span key={l}><strong>{l}</strong> {CLINCH_LETTER_MEANING[l].replace("Clinched ", "clinched ")}</span>
      ))}
      {champion && <span>&#127942; league champion</span>}
    </div>
  );
}

function StreakBadge({ streak }: { streak: string }) {
  const isWin = streak.startsWith("W");
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 3, fontWeight: 700, color: isWin ? "oklch(0.38 0.15 150)" : "oklch(0.52 0.22 25)", fontSize: "0.75rem" }}>
      {isWin ? <TrendingUp size={11} /> : <TrendingDown size={11} />}
      {streak}
    </span>
  );
}

// ── Matchup Widget ────────────────────────────────────────────────────────────

/**
 * Renders one rivalry game's ticker content -- team logos inline with the
 * team names, showing a live score once either team has started scoring
 * (a simple, reasonable proxy for "the matchup is underway," since a
 * fantasy matchup spans many individual NFL games rather than one), or
 * just the matchup announcement before that.
 *
 * A standalone component (not inline logic in a loop) specifically so
 * useOwnerMatchupScore can be called once per rivalry game safely --
 * there can be more than one rivalry game declared in the same week
 * (each owner declares independently), and hooks can't be called in a
 * loop within a single component, but multiple separate component
 * instances each calling the same hook once is perfectly fine.
 */
function RivalryTickerMessage({ teamId, opponentTeamId, teamName, opponentName, week }: {
  teamId: string; opponentTeamId: string; teamName: string; opponentName: string; week: number;
}) {
  const { myScore, oppScore } = useOwnerMatchupScore(teamId, opponentTeamId, week);
  const isLive = myScore > 0 || oppScore > 0;
  const logoStyle: React.CSSProperties = { display: "inline-block", verticalAlign: "middle", margin: "0 0.3em" };
  return (
    <>
      {isLive ? "🔥 RIVALRY GAME LIVE: " : "🔥 RIVALRY GAME THIS WEEK: "}
      <TeamLogo teamName={teamName} size={20} round style={logoStyle} />
      {teamName}
      {isLive && ` ${myScore.toFixed(1)}`}
      {" vs "}
      <TeamLogo teamName={opponentName} size={20} round style={logoStyle} />
      {opponentName}
      {isLive && ` ${oppScore.toFixed(1)}`}
    </>
  );
}

function MatchupWidget({ ownerKey, standings }: { ownerKey: string; standings: DbStanding[] }) {
  const currentWeek = getLineupDefaultWeek();
  const weekData = SCHEDULE_2026.find(w => w.week === currentWeek);
  const matchup = weekData?.matchups.find(m => m[0] === ownerKey || m[1] === ownerKey);

  const myTeam = OWNER_TO_TEAM[ownerKey] ?? ownerKey;
  const oppKey = matchup ? (matchup[0] === ownerKey ? matchup[1] : matchup[0]) : "";
  const oppTeam = OWNER_TO_TEAM[oppKey] ?? oppKey;
  const myTeamId = OWNER_TO_TEAM_ID[ownerKey] ?? `team-${ownerKey.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
  const oppTeamId = OWNER_TO_TEAM_ID[oppKey] ?? `team-${oppKey.toLowerCase().replace(/[^a-z0-9]/g, "")}`;

  // Hooks must run unconditionally on every render (Rules of Hooks) -- both
  // "not found" cases below return null only after this call, using "" for
  // oppTeam when there's genuinely no matchup this week rather than
  // skipping the hook call itself.
  const { myScore, oppScore } = useOwnerMatchupScore(myTeamId, oppTeamId, currentWeek);
  // Live median for THIS week's scores, not the cumulative season pts_for
  // from standings (which only moves on finalize and so showed last week's
  // median mid-week). Matches the Live Scoring scoreboard median.
  const { median: liveMedian, scoresByTeam } = useLeagueWeekMedian(ALL_TEAM_IDS, currentWeek);

  if (!weekData) return null;
  // An owner with no game this week (a team that lost in the playoffs, or has a
  // bye) still sees the other games below; only their own matchup card is skipped.
  const hasOwnGame = Boolean(matchup);

  const myTeamData = standings.find(t => t.team_name === myTeam);
  const oppTeamData = standings.find(t => t.team_name === oppTeam);

  // The other five head-to-head games this week (everything not involving
  // the viewer), each with both teams' live scores.
  const otherGames = weekData.matchups.filter(m => m[0] !== ownerKey && m[1] !== ownerKey);
  // With no game of their own, the viewer needs the panel only once real games exist.
  const showOtherGames = shouldShowAroundTheLeague(otherGames, hasOwnGame);

  return (
    <>
    {hasOwnGame && (
    <Link href={`/live?week=${currentWeek}`} style={{ textDecoration: "none", display: "block" }}>
    <div className="wrc-card" style={{ marginBottom: "1.25rem", cursor: "pointer", transition: "box-shadow 0.15s", boxShadow: "0 1px 4px rgba(0,0,0,0.08)" }}
      onMouseEnter={e => (e.currentTarget.style.boxShadow = "0 4px 16px rgba(0,0,0,0.13)")}
      onMouseLeave={e => (e.currentTarget.style.boxShadow = "0 1px 4px rgba(0,0,0,0.08)")}
    >
      <div className="wrc-card-gold-stripe" />
      <div style={{ padding: "0.875rem 1.25rem" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "0.75rem" }}>
          <span style={{ fontFamily: "Barlow Condensed, sans-serif", fontSize: "0.75rem", fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase" as const, color: "oklch(0.55 0.16 85)" }}>
            Week {currentWeek} Matchup · {weekData.dates}
          </span>
          <span style={{ fontFamily: "Barlow Condensed, sans-serif", fontSize: "0.68rem", fontWeight: 700, letterSpacing: "0.06em", color: "oklch(0.42 0.15 150)", textTransform: "uppercase" as const }}>
            View Live →
          </span>
        </div>

        {/* H2H Matchup */}
        <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", marginBottom: "0.75rem" }}>
          <div style={{ flex: 1, display: "flex", flexDirection: "column" as const, alignItems: "center", gap: "0.25rem" }}>
            <div style={{ fontFamily: "Barlow Condensed, sans-serif", fontSize: "1.6rem", fontWeight: 900, color: "oklch(0.22 0.08 150)" }}>{myScore.toFixed(1)}</div>
            <TeamLogo teamName={myTeam} size={40} round style={{ border: "2px solid oklch(0.88 0.04 150)", flexShrink: 0 }} />
            <div style={{ fontFamily: "Barlow Condensed, sans-serif", fontSize: "0.88rem", fontWeight: 800, color: "oklch(0.18 0.06 150)", letterSpacing: "0.02em", textAlign: "center" as const }}>{myTeam}</div>
            <div style={{ fontSize: "0.68rem", color: "oklch(0.5 0.04 150)", marginTop: 2 }}>{myTeamData ? `${myTeamData.wins}-${myTeamData.losses}` : ""}</div>
          </div>
          <div style={{ fontFamily: "Barlow Condensed, sans-serif", fontSize: "1.2rem", fontWeight: 900, color: "oklch(0.55 0.16 85)", padding: "0.2rem 0.75rem", background: "oklch(0.97 0.04 85)", borderRadius: 8, border: "1.5px solid oklch(0.85 0.12 85)" }}>VS</div>
          <div style={{ flex: 1, display: "flex", flexDirection: "column" as const, alignItems: "center", gap: "0.25rem" }}>
            <div style={{ fontFamily: "Barlow Condensed, sans-serif", fontSize: "1.6rem", fontWeight: 900, color: "oklch(0.22 0.08 150)" }}>{oppScore.toFixed(1)}</div>
            <TeamLogo teamName={oppTeam} size={40} round style={{ border: "2px solid oklch(0.88 0.04 150)", flexShrink: 0 }} />
            <div style={{ fontFamily: "Barlow Condensed, sans-serif", fontSize: "0.88rem", fontWeight: 800, color: "oklch(0.18 0.06 150)", letterSpacing: "0.02em", textAlign: "center" as const }}>{oppTeam}</div>
            <div style={{ fontSize: "0.68rem", color: "oklch(0.5 0.04 150)", marginTop: 2 }}>{oppTeamData ? `${oppTeamData.wins}-${oppTeamData.losses}` : ""}</div>
          </div>
        </div>

        {/* League Median (not used in the playoffs) */}
        {!isPlayoffWeek(currentWeek) && (
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", padding: "0.5rem 0.75rem", background: "oklch(0.96 0.02 150)", borderRadius: 8, border: "1px solid oklch(0.88 0.04 150)" }}>
            <span style={{ fontSize: "0.68rem", fontFamily: "Barlow Condensed, sans-serif", fontWeight: 700, letterSpacing: "0.06em", color: "oklch(0.45 0.06 150)", textTransform: "uppercase" as const }}>League Median</span>
            <span style={{ flex: 1 }} />
            <span style={{ fontWeight: 700, fontSize: "0.88rem", color: "oklch(0.28 0.09 150)" }}>{liveMedian !== null ? `${liveMedian.toFixed(1)} pts` : "—"}</span>
            <span style={{ fontSize: "0.65rem", color: "oklch(0.55 0.04 150)" }}>· Beat median = +1W</span>
          </div>
        )}
      </div>
    </div>
    </Link>
    )}

    {/* All the other games this week in one compact panel, deliberately
        smaller and centered under the matchup card, but wide enough that full
        team names show on desktop instead of truncating. Links to Live Scoring. */}
    {showOtherGames && (
      <Link href={`/live?week=${currentWeek}`} style={{ textDecoration: "none", display: "block" }}>
        <div className="wrc-card" style={{ maxWidth: 620, margin: "0 auto 1.25rem", padding: "0.6rem 0.9rem", cursor: "pointer", boxShadow: "0 1px 3px rgba(0,0,0,0.06)", transition: "box-shadow 0.15s" }}
          onMouseEnter={e => (e.currentTarget.style.boxShadow = "0 3px 12px rgba(0,0,0,0.11)")}
          onMouseLeave={e => (e.currentTarget.style.boxShadow = "0 1px 3px rgba(0,0,0,0.06)")}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "0.5rem" }}>
            <span style={{ fontFamily: "Barlow Condensed, sans-serif", fontSize: "0.68rem", fontWeight: 700, letterSpacing: "0.07em", textTransform: "uppercase" as const, color: "oklch(0.45 0.06 150)" }}>
              Around the League · Wk {currentWeek}
            </span>
            <span style={{ fontFamily: "Barlow Condensed, sans-serif", fontSize: "0.6rem", fontWeight: 700, letterSpacing: "0.05em", color: "oklch(0.42 0.15 150)", textTransform: "uppercase" as const }}>
              Live →
            </span>
          </div>
          {otherGames.map((game, gi) => {
            const sides = game.map(owner => {
              const name = OWNER_TO_TEAM[owner] ?? owner;
              const id = OWNER_TO_TEAM_ID[owner] ?? `team-${owner.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
              return { name, isTbd: owner === "TBD", score: scoresByTeam[id] ?? 0 };
            });
            const [a, b] = sides;
            const hasScores = !a.isTbd && !b.isTbd && (a.score > 0 || b.score > 0);
            const scoreStyle = (winning: boolean) => ({ fontFamily: "Barlow Condensed, sans-serif", fontSize: "1rem", fontWeight: winning ? 900 : 700, color: winning ? "oklch(0.3 0.12 150)" : "oklch(0.45 0.04 150)", minWidth: 34, flexShrink: 0 });
            const nameStyle = (winning: boolean) => ({ flex: 1, minWidth: 0, fontFamily: "Barlow Condensed, sans-serif", fontSize: "0.82rem", fontWeight: winning ? 800 : 600, color: "oklch(0.2 0.06 150)", whiteSpace: "nowrap" as const, overflow: "hidden", textOverflow: "ellipsis" });
            const aWin = hasScores && a.score > b.score;
            const bWin = hasScores && b.score > a.score;
            const logo = (side: typeof a) => side.isTbd
              ? <div style={{ width: 22, height: 22, borderRadius: "50%", background: "oklch(0.92 0.02 150)", flexShrink: 0 }} />
              : <TeamLogo teamName={side.name} size={22} round style={{ border: "1.5px solid oklch(0.9 0.03 150)", flexShrink: 0 }} />;
            return (
              <div key={gi} style={{ display: "flex", alignItems: "center", gap: "0.4rem", padding: "0.32rem 0", borderTop: gi > 0 ? "1px solid oklch(0.93 0.015 150)" : "none" }}>
                {/* Left team: name · logo · score */}
                <div style={{ flex: 1, display: "flex", alignItems: "center", gap: "0.35rem", minWidth: 0 }}>
                  <span style={{ ...nameStyle(aWin), textAlign: "right" as const }}>{a.isTbd ? "TBD" : a.name}</span>
                  {logo(a)}
                  <span style={{ ...scoreStyle(aWin), textAlign: "right" as const }}>{a.isTbd ? "—" : a.score.toFixed(1)}</span>
                </div>
                <span style={{ fontFamily: "Barlow Condensed, sans-serif", fontSize: "0.62rem", fontWeight: 800, letterSpacing: "0.05em", color: "oklch(0.55 0.14 85)", textTransform: "uppercase" as const, flexShrink: 0 }}>vs</span>
                {/* Right team: score · logo · name */}
                <div style={{ flex: 1, display: "flex", alignItems: "center", gap: "0.35rem", justifyContent: "flex-end", minWidth: 0 }}>
                  <span style={{ ...scoreStyle(bWin), textAlign: "left" as const }}>{b.isTbd ? "—" : b.score.toFixed(1)}</span>
                  {logo(b)}
                  <span style={{ ...nameStyle(bWin), textAlign: "left" as const }}>{b.isTbd ? "TBD" : b.name}</span>
                </div>
              </div>
            );
          })}
        </div>
      </Link>
    )}
    </>
  );
}

// ── Injury Report ─────────────────────────────────────────────────────────────

interface InjuryItem {
  playerName: string;
  pos: string;
  nflTeam: string;
  headline: string;
  published: string;
  url?: string;
}

// ownerKey (e.g. "Shawn") → Supabase team_id (e.g. "team-shawn")
const OWNER_TO_TEAM_ID: Record<string, string> = {
  "Jonas":    "team-jonas",
  "David R.": "team-davidr",
  "Jason":    "team-jason",
  "Keith":    "team-keith",
  "Dan":      "team-dan",
  "Scott N.": "team-scottn",
  "Bill":     "team-bill",
  "Jamie":    "team-jamie",
  "Scott M.": "team-scottm",
  "David S.": "team-davids",
  "Shawn":    "team-shawn",
  "Greg":     "team-greg",
};

// All 12 Supabase team ids, for the league-wide live median.
const ALL_TEAM_IDS = Object.values(OWNER_TO_TEAM_ID);

function InjuryReport({ ownerKey }: { ownerKey: string }) {
  const [items, setItems] = useState<PlayerNewsItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [myTeamOnly, setMyTeamOnly] = useState(true);

  const teamId = OWNER_TO_TEAM_ID[ownerKey] ?? `team-${ownerKey.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
  const [myPlayers, setMyPlayers] = useState<{ name: string; pos: string; nflTeam: string }[]>([]);
  const fantasyProsInjuries = trpc.fantasyPros.injuries.useQuery({ year: 2026, week: getLineupDefaultWeek() || 1 }, { staleTime: 20 * 60_000 });
  useEffect(() => {
    supabase.from("players").select("name,position,nfl_team").eq("team_id", teamId).then(({ data }) => {
      if (data) setMyPlayers(data.map((p: { name: string; position: string; nfl_team: string }) => ({ name: p.name, pos: p.position, nflTeam: p.nfl_team })));
    });
  }, [teamId]);

  const fetchInjuries = useCallback(async () => {
    setLoading(true);
    try {
      const roster = new Map(myPlayers.map(p => [normalizeRosterName(p.name), p]));
      const found = (fantasyProsInjuries.data ?? []).filter(i => roster.has(normalizeRosterName(i.name))).map(i => {
        const player = roster.get(normalizeRosterName(i.name));
        const status = i.shortStatus || i.status || "Injury update";
        const context = [i.comment || `${i.name} is currently listed as ${status}.`, i.practiceInjuryType ? `Practice injury: ${i.practiceInjuryType}` : "", formatPlayChance(i.probabilityOfPlaying, status), i.practices.length ? `Practice: ${i.practices.join(" / ")}` : ""].filter(Boolean).join(" · ");
        return { playerName: player?.name ?? i.name, pos: player?.pos ?? "", nflTeam: player?.nflTeam ?? i.team, headline: `${status}${i.injuryType ? ` · ${i.injuryType}` : ""}`, description: context, published: i.updated || new Date().toISOString(), isInjury: true, source: "FantasyPros" } as PlayerNewsItem;
      });
      // Most recent update first.
      found.sort((a, b) => new Date(b.published).getTime() - new Date(a.published).getTime());
      setItems(found);
    } catch {
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, [myPlayers, fantasyProsInjuries.data]);

  useEffect(() => { fetchInjuries(); }, [fetchInjuries]);

  const displayed = items;

  return (
    <div className="wrc-card" style={{ marginBottom: "1.25rem" }}>
      <div className="wrc-card-gold-stripe" />
      <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", padding: "0.875rem 1rem 0.6rem" }}>
        <span style={{ fontFamily: "Barlow Condensed, sans-serif", fontSize: "1rem", fontWeight: 800, color: "oklch(0.18 0.06 150)", flex: 1 }}>Injuries</span>
        <button
          disabled
          style={{ display: "flex", alignItems: "center", gap: "0.3rem", padding: "0.3rem 0.75rem", borderRadius: 20, border: "1.5px solid oklch(0.82 0.04 150)", background: "white", color: "oklch(0.35 0.06 150)", fontFamily: "Barlow Condensed, sans-serif", fontSize: "0.72rem", fontWeight: 700, cursor: "pointer", letterSpacing: "0.02em" }}
        >
          My Roster
        </button>
        <button onClick={fetchInjuries} style={{ background: "none", border: "none", cursor: "pointer", color: "oklch(0.55 0.06 150)", padding: "0.2rem", borderRadius: 4, display: "flex", alignItems: "center" }} title="Refresh">
          <RefreshCw size={13} style={{ animation: loading ? "spin 1s linear infinite" : "none" }} />
        </button>
      </div>

      {loading ? (
        <div style={{ padding: "1rem 1.25rem" }}>
          {[1,2,3].map(i => (
            <div key={i} className="skeleton-shimmer" style={{ height: 44, borderRadius: 8, marginBottom: "0.5rem" }} />
          ))}
        </div>
      ) : displayed.length === 0 ? (
        <div style={{ padding: "1.25rem 1.25rem 1rem", textAlign: "center" as const, color: "oklch(0.55 0.04 150)", fontSize: "0.82rem" }}>
          <AlertTriangle size={20} style={{ margin: "0 auto 0.4rem", display: "block", opacity: 0.35 }} />
          {myTeamOnly ? "No injury news found for your players" : "No injury news found"}
        </div>
      ) : (
        <div style={{ paddingBottom: "0.25rem" }}>
          {displayed.map((item, i) => (
            <PlayerNewsRow key={i} item={item} isFirst={i === 0} showDetails />
          ))}
        </div>
      )}
    </div>
  );
}

// ── Player News ───────────────────────────────────────────────────────────────

function MyTeamNews({ ownerKey }: { ownerKey: string }) {
  const [showAllNews, setShowAllNews] = useState(false);

  const teamId = OWNER_TO_TEAM_ID[ownerKey] ?? `team-${ownerKey.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
  const [myPlayers, setMyPlayers] = useState<{ name: string; pos: string; nflTeam: string }[]>([]);
  useEffect(() => {
    supabase.from("players").select("name,position,nfl_team").eq("team_id", teamId).then(({ data }) => {
      if (data) setMyPlayers(data.map((p: { name: string; position: string; nfl_team: string }) => ({ name: p.name, pos: p.position, nflTeam: p.nfl_team })));
    });
  }, [teamId]);

  const rosterInput = useMemo(() => ({ players: myPlayers.map(player => ({ name: player.name, pos: player.pos })), feedVersion: 2 as const }), [myPlayers]);
  const draftPlayerPool = useDraftPlayerUniverse();

  // Tank01 is the default/primary source here (FantasyPros has been
  // unreliable -- see the 500/day rate limit work). Matches each Tank01
  // news item to a roster player via ESPN id, same proven approach
  // already used on the dedicated News page (PlayerNews.tsx).
  const [tank01News, setTank01News] = useState<import("@/hooks/useNFLNews").Tank01NewsItem[]>([]);
  const [tank01Loading, setTank01Loading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    setTank01Loading(true);
    fetchTank01News().then(items => {
      if (!cancelled) { setTank01News(items); setTank01Loading(false); }
    }).catch(() => { if (!cancelled) setTank01Loading(false); });
    return () => { cancelled = true; };
  }, []);

  const espnIdByPlayerName = useMemo(() => {
    const map = new Map<string, string>();
    for (const player of myPlayers) {
      const poolPlayer = draftPlayerPool.find(p => p.name.toLowerCase() === player.name.toLowerCase());
      if (poolPlayer?.sourcePlayerId) map.set(player.name.toLowerCase(), poolPlayer.sourcePlayerId);
    }
    return map;
  }, [myPlayers, draftPlayerPool]);

  const tank01Items = useMemo(() => {
    if (myPlayers.length === 0) return [];
    const result: PlayerNewsItem[] = [];
    for (const item of tank01News) {
      const espnId = item.playerIDs?.[0];
      if (!espnId) continue;
      const player = myPlayers.find(p => espnIdByPlayerName.get(p.name.toLowerCase()) === espnId);
      if (!player) continue;
      result.push({
        playerName: player.name,
        pos: player.pos,
        nflTeam: player.nflTeam,
        headline: item.title,
        published: new Date().toISOString(),
        url: item.link,
        source: "Tank01",
      });
    }
    return result;
  }, [tank01News, myPlayers, espnIdByPlayerName]);

  // FantasyPros roster news is shown alongside Tank01, not just as a
  // fallback: FantasyPros stories carry an analyst write-up and impact
  // note that Tank01 headlines don't, so an owner wants both even for the
  // same player. Served from the FantasyPros hub cache, so this costs no
  // API calls.
  const fantasyProsRosterNews = trpc.fantasyPros.rosterNews.useQuery(rosterInput, {
    enabled: rosterInput.players.length > 0,
    staleTime: 15 * 60_000,
  });

  const items = useMemo(() => {
    const fantasyProsItems = mapRosterNewsForDisplay(fantasyProsRosterNews.data ?? [], myPlayers) as PlayerNewsItem[];
    // Both sources, deduped only on an identical headline for the same
    // player, newest first. Tank01 items carry no timestamp of their own
    // and are stamped at load time, so they sort with today's stories.
    const seen = new Set<string>();
    const merged: PlayerNewsItem[] = [];
    for (const item of [...fantasyProsItems, ...tank01Items]) {
      const key = `${item.playerName.toLowerCase()}|${item.headline.trim().toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
    return merged.sort((a, b) => new Date(b.published).getTime() - new Date(a.published).getTime());
  }, [tank01Items, fantasyProsRosterNews.data, myPlayers]);
  const loading = tank01Loading || (myPlayers.length === 0 && !fantasyProsRosterNews.isFetched);

  /*
      const res = await fetch("https://site.api.espn.com/apis/site/v2/sports/football/nfl/news?limit=100");
      const json = await res.json();
      const allArticles: ESPNArticle[] = json.articles ?? [];

      // Build news items from all articles that have an athlete category
      const found: PlayerNewsItem[] = [];
      const seen = new Set<string>();
      for (const a of allArticles) {
        if (seen.has(a.headline)) continue;
        const athleteId = getAthleteId(a.categories);
        const athleteCat = (a.categories ?? []).find(c => c.type === "athlete");
        const playerName = athleteCat?.description ?? "";
        if (!playerName) continue;
        seen.add(a.headline);
        const myP = myPlayers.find(p =>
          p.name.toLowerCase() === playerName.toLowerCase() ||
          // Exact full-name match only — no last-name fallback to avoid false positives
          false
        );
        found.push({
          playerName,
          pos: myP?.pos ?? "",
          nflTeam: myP?.nflTeam ?? "",
          headline: a.headline,
          description: a.description,
          published: a.published,
          url: a.links?.web?.href,
          athleteId,
        });
      }
      setItems(found.sort((a, b) => new Date(b.published).getTime() - new Date(a.published).getTime()).slice(0, 50));*/

  const preview = useMemo(() => getRosterBriefingPreview(items, 8, 2), [items]);
  const displayed = showAllNews ? items : preview;

  return (
    <div className="wrc-card" style={{ marginBottom: "1.25rem" }}>
      <div className="wrc-card-gold-stripe" />
      <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", padding: "0.875rem 1rem 0.6rem" }}>
        <span style={{ fontFamily: "Barlow Condensed, sans-serif", fontSize: "1rem", fontWeight: 800, color: "oklch(0.18 0.06 150)", flex: 1 }}>Player News</span>
        <span style={{ padding: "0.3rem 0.75rem", borderRadius: 20, border: "1.5px solid oklch(0.82 0.04 150)", background: "white", color: "oklch(0.35 0.06 150)", fontFamily: "Barlow Condensed, sans-serif", fontSize: "0.72rem", fontWeight: 700, letterSpacing: "0.02em" }}>My Roster</span>
        <button onClick={() => fantasyProsRosterNews.refetch()} style={{ background: "none", border: "none", cursor: "pointer", color: "oklch(0.55 0.06 150)", padding: "0.2rem", borderRadius: 4, display: "flex", alignItems: "center" }} title="Refresh">
          <RefreshCw size={13} style={{ animation: loading ? "spin 1s linear infinite" : "none" }} />
        </button>
      </div>

      {loading ? (
        <div style={{ padding: "1rem 1.25rem" }}>
          {[1,2,3,4,5].map(i => (
            <div key={i} className="skeleton-shimmer" style={{ height: 52, borderRadius: 8, marginBottom: "0.5rem" }} />
          ))}
        </div>
      ) : displayed.length === 0 ? (
        <div style={{ padding: "1.25rem 1.25rem 1rem", textAlign: "center" as const, color: "oklch(0.55 0.04 150)", fontSize: "0.82rem" }}>
          <Newspaper size={20} style={{ margin: "0 auto 0.4rem", display: "block", opacity: 0.35 }} />
          No current FantasyPros news found for your roster
        </div>
      ) : (
        <div style={{ paddingBottom: "0.25rem" }}>
          {displayed.map((item, i) => (
            <PlayerNewsRow key={i} item={item} isFirst={i === 0} showDetails />
          ))}
          {items.length > preview.length && (
            <button onClick={() => setShowAllNews(value => !value)} style={{ width: "calc(100% - 2rem)", margin: "0.5rem 1rem 0.25rem", padding: "0.55rem", borderRadius: 8, border: "1px solid oklch(0.85 0.04 150)", background: "oklch(0.98 0.01 150)", color: "oklch(0.32 0.08 150)", fontFamily: "Barlow Condensed, sans-serif", fontSize: "0.78rem", fontWeight: 700, cursor: "pointer" }}>
              {showAllNews ? "Show fewer updates" : `Show all ${items.length} updates`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ── Main Standings Page ───────────────────────────────────────────────────────

export default function Standings() {
  const { franchise, authLoading } = useAuth();
  const [dbStandings, setDbStandings] = useState<DbStanding[]>([]);
  const [standingsLoading, setStandingsLoading] = useState(true);
  const playoffBadges = usePlayoffBadges();

  useEffect(() => {
    async function loadStandings() {
      setStandingsLoading(true);
      const { data } = await supabase.from("team_standings").select("*");
      if (data && data.length > 0) setDbStandings(data as DbStanding[]);
      setStandingsLoading(false);
    }
    loadStandings();
    // Subscribe to realtime updates
    const channel = supabase.channel("standings-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "team_standings" }, () => loadStandings())
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, []);

  const DIVISIONS = useMemo(() => {
    if (dbStandings.length === 0) return [];
    return buildDivisionsFromDb(dbStandings);
  }, [dbStandings]);

  // Derive the schedule owner key from franchise owner name
  const ownerKey = franchise?.owner ?? null;

  const currentWeek = getLineupDefaultWeek();
  const allRivalryGamesQuery = trpc.league.allRivalryGames.useQuery();
  const rivalryGamesThisWeek = (allRivalryGamesQuery.data ?? []).filter(g => g.week === currentWeek && !g.resolved);

  const tickerMessages = rivalryGamesThisWeek.map(g => (
    <RivalryTickerMessage
      key={`${g.teamId}-${g.opponentTeamId}`}
      teamId={g.teamId}
      opponentTeamId={g.opponentTeamId}
      teamName={g.teamName}
      opponentName={g.opponentName}
      week={g.week}
    />
  ));

  // Compact table styles (smaller font for mobile)
  const TH_COMPACT: React.CSSProperties = {
    textAlign: "center",
    whiteSpace: "nowrap",
    padding: "0.4rem 0.35rem",
    fontSize: "0.68rem",
    fontFamily: "Barlow Condensed, sans-serif",
    fontWeight: 700,
    letterSpacing: "0.06em",
    color: "rgba(255,255,255,0.9)",
  };
  const TD_COMPACT: React.CSSProperties = {
    textAlign: "center",
    padding: "0.4rem 0.35rem",
    fontSize: "0.75rem",
  };
  const TH_GROUP: React.CSSProperties = {
    ...TH_COMPACT,
    borderLeft: "2px solid rgba(255,255,255,0.25)",
    borderBottom: "2px solid rgba(255,255,255,0.25)",
  };

  return (
    <div className="bg-crowd bg-overlay" style={{ minHeight: "100vh" }}>
      <Navigation showTicker={rivalryGamesThisWeek.length > 0} tickerMessages={tickerMessages} teamName={franchise?.team_name} />

      <div style={{ maxWidth: 900, margin: "0 auto", padding: "1.5rem 0.75rem 3rem" }}>
        {/* Page Title */}
        <div className="wrc-page-title" style={{ padding: "1rem 0 1.25rem" }}>
          <h1>WRC Fantasy Football 2026</h1>
        </div>

        <TradeDeadlineCountdown />

        {/* Weekly Matchup Widget — only when logged in */}
        {!authLoading && ownerKey && (
          <MatchupWidget ownerKey={ownerKey} standings={dbStandings} />
        )}

        {/* Division Standings Tables */}
        {standingsLoading ? (
          <div style={{ padding: "1rem 0" }}>
            {[1,2,3].map(i => (
              <div key={i} className="skeleton-shimmer" style={{ height: 180, borderRadius: 12, marginBottom: "1.25rem" }} />
            ))}
          </div>
        ) : DIVISIONS.map((division) => {
          const leader = division.teams[0];
          return (
            <div key={division.name} className="wrc-card" style={{ marginBottom: "1.25rem" }}>
              <div className="wrc-card-gold-stripe" />
              <div className="wrc-division-header">{division.name}</div>
              <div style={{ overflowX: "auto" }}>
                <table className="wrc-table" style={{ minWidth: 700, tableLayout: "fixed" }}>
                  {/* Fixed column widths, the same in every division's table, so the
                      columns line up from one division to the next. With automatic
                      widths each table sized itself to its own team names. The Team
                      column takes whatever width is left. One <col> per column, in
                      order: rank, team, W-L, GB, FPts, the six H2H/median/division
                      W and L cells, PA, streak -- 13 in all, matching the 13 cells
                      in a body row. Adding a column means adding a <col> here too,
                      or every width after it shifts onto the wrong column. */}
                  <colgroup>
                    <col style={{ width: 28 }} />
                    <col />
                    <col style={{ width: 56 }} />
                    <col style={{ width: 44 }} />
                    <col style={{ width: 64 }} />
                    {Array.from({ length: 6 }, (_, i) => <col key={i} style={{ width: 40 }} />)}
                    <col style={{ width: 64 }} />
                    <col style={{ width: 64 }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th style={{ width: 28, padding: "0.4rem 0.25rem", fontSize: "0.65rem" }}></th>
                      <th style={{ textAlign: "left", minWidth: 140, padding: "0.4rem 0.5rem", fontFamily: "Barlow Condensed, sans-serif", fontSize: "0.68rem", letterSpacing: "0.06em", fontWeight: 700 }}>Team</th>
                      <th style={TH_COMPACT}>W-L</th>
                      <th style={TH_COMPACT}>GB</th>
                      <th style={{ ...TH_COMPACT, color: "oklch(0.88 0.15 85)", fontWeight: 800 }}>FPts</th>
                      <th style={{ ...TH_GROUP }} colSpan={2}>
                        <div style={{ fontFamily: "Barlow Condensed, sans-serif", fontSize: "0.68rem", fontWeight: 800, letterSpacing: "0.06em", marginBottom: 2, color: "rgba(255,255,255,0.95)" }}>Head to Head</div>
                        <div style={{ display: "flex", justifyContent: "space-around", fontSize: "0.65rem", fontWeight: 700, color: "rgba(255,255,255,0.7)" }}><span>W</span><span>L</span></div>
                      </th>
                      <th style={{ ...TH_GROUP }} colSpan={2}>
                        <div style={{ fontFamily: "Barlow Condensed, sans-serif", fontSize: "0.68rem", fontWeight: 800, letterSpacing: "0.06em", marginBottom: 2, color: "rgba(255,255,255,0.95)" }}>Median</div>
                        <div style={{ display: "flex", justifyContent: "space-around", fontSize: "0.65rem", fontWeight: 700, color: "rgba(255,255,255,0.7)" }}><span>W</span><span>L</span></div>
                      </th>
                      <th style={{ ...TH_GROUP }} colSpan={2}>
                        <div style={{ fontFamily: "Barlow Condensed, sans-serif", fontSize: "0.68rem", fontWeight: 800, letterSpacing: "0.06em", marginBottom: 2, color: "rgba(255,255,255,0.95)" }}>Division</div>
                        <div style={{ display: "flex", justifyContent: "space-around", fontSize: "0.65rem", fontWeight: 700, color: "rgba(255,255,255,0.7)" }}><span>W</span><span>L</span></div>
                      </th>
                      <th style={{ ...TH_COMPACT, textAlign: "right" }}>PA</th>
                      <th style={TH_COMPACT}>Streak</th>
                    </tr>
                  </thead>
                  <tbody>
                    {division.teams.map((team, i) => {
                      const isMyTeam = team.team === franchise?.team_name;
                      const gb = gamesBack(leader.w, leader.l, team.w, team.l);
                      return (
                        <tr key={team.team} className="wrc-row-hover" style={{
                          background: isMyTeam
                            ? "oklch(0.93 0.04 150)"
                            : i % 2 === 0 ? "white" : "oklch(0.975 0.003 150)",
                          fontWeight: isMyTeam ? 600 : 400,
                        }}>
                          {/* Rank */}
                          <td style={{ textAlign: "center", padding: "0.35rem 0.25rem", fontSize: "0.7rem", color: "oklch(0.55 0.04 150)", fontWeight: 600 }}>{team.rank}</td>
                          {/* Team name — links to lineup page */}
                          <td style={{ padding: "0.4rem 0.5rem" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                              <TeamLogo teamName={team.team} size={28} />
                              <div>
                                <div style={{ display: "flex", alignItems: "center" }}>
                                  <PlayoffLetter badge={playoffBadges.get(team.owner)} />
                                  {TEAM_NAME_TO_ID[team.team] ? (
                                    <Link href={`/lineup/${TEAM_NAME_TO_ID[team.team]}`}>
                                      <div style={{ fontWeight: 700, fontSize: "0.8rem", color: "oklch(0.25 0.12 220)", lineHeight: 1.2, cursor: "pointer", textDecoration: "underline", textDecorationColor: "oklch(0.65 0.08 220)" }}>{team.team}</div>
                                    </Link>
                                  ) : (
                                    <div style={{ fontWeight: 700, fontSize: "0.8rem", color: "oklch(0.18 0.05 150)", lineHeight: 1.2 }}>{team.team}</div>
                                  )}
                                  <PlayoffTrophy badge={playoffBadges.get(team.owner)} />
                                </div>
                                <div style={{ fontSize: "0.62rem", color: "oklch(0.5 0.04 150)" }}>{team.owner}</div>
                              </div>
                            </div>
                          </td>
                          {/* W-L */}
                          <td style={TD_COMPACT}>
                            <span style={{ fontWeight: 700, color: "oklch(0.28 0.09 150)", fontSize: "0.78rem" }}>{team.w}</span>
                            <span style={{ color: "oklch(0.65 0.03 150)", margin: "0 1px", fontSize: "0.7rem" }}>-</span>
                            <span style={{ color: "oklch(0.45 0.04 150)", fontSize: "0.78rem" }}>{team.l}</span>
                          </td>
                          {/* GB */}
                          <td style={{ ...TD_COMPACT, fontWeight: gb === "—" ? 400 : 600, color: gb === "—" ? "oklch(0.65 0.03 150)" : "oklch(0.35 0.06 150)" }}>{gb}</td>
                          {/* FPts */}
                          <td style={{ ...TD_COMPACT, fontWeight: 700, color: "oklch(0.38 0.16 85)" }}>{team.pf.toFixed(1)}</td>
                          {/* H2H */}
                          <td style={{ ...TD_COMPACT, borderLeft: "2px solid oklch(0.82 0.06 150)", color: "oklch(0.38 0.15 150)", fontWeight: 700 }}>{team.h2hW}</td>
                          <td style={{ ...TD_COMPACT, color: "oklch(0.52 0.22 25)" }}>{team.h2hL}</td>
                          {/* Median */}
                          <td style={{ ...TD_COMPACT, borderLeft: "2px solid oklch(0.82 0.06 150)", color: "oklch(0.38 0.15 150)", fontWeight: 700 }}>{team.medW}</td>
                          <td style={{ ...TD_COMPACT, color: "oklch(0.52 0.22 25)" }}>{team.medL}</td>
                          {/* Division */}
                          <td style={{ ...TD_COMPACT, borderLeft: "2px solid oklch(0.82 0.06 150)", color: "oklch(0.38 0.15 150)", fontWeight: 700 }}>{team.divW}</td>
                          <td style={{ ...TD_COMPACT, color: "oklch(0.52 0.22 25)" }}>{team.divL}</td>
                          {/* PA */}
                          <td style={{ ...TD_COMPACT, borderLeft: "1px solid oklch(0.92 0.005 150)", textAlign: "right", color: "oklch(0.5 0.04 150)" }}>{team.pa.toFixed(1)}</td>
                          {/* Streak */}
                          <td style={TD_COMPACT}><StreakBadge streak={team.streak} /></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          );
        })}

        <PlayoffBadgeLegend badges={playoffBadges} />

        {/* Injury Report + Player News — only when logged in */}
        {!authLoading && ownerKey && (
          <>
            <InjuryReport ownerKey={ownerKey} />
            <MyTeamNews ownerKey={ownerKey} />
          </>
        )}

        {/* Not logged in prompt */}
        {!authLoading && !ownerKey && (
          <div className="wrc-card" style={{ textAlign: "center", padding: "1.5rem", color: "oklch(0.5 0.04 150)", fontSize: "0.82rem" }}>
            Sign in to see your weekly matchup, injury report, and player news.
          </div>
        )}
      </div>
    </div>
  );
}
