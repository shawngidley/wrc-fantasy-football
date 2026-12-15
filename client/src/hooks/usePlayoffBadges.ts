import { useCallback, useEffect, useMemo, useState } from "react";
import { supabase } from "@/lib/supabase";
import { TEAMS } from "@/lib/wrcData";
import {
  buildBracket, finalRegularSeasonWeeks, seedField, standingsThroughWeek,
  type ResultRow,
} from "@/lib/playoffPicture";
import { playoffBadges, type PlayoffBadge } from "@/lib/standingsBadges";

const PLAYOFF_TEAMS = TEAMS.map(t => ({ owner: t.owner, teamName: t.teamName, division: t.division }));

/** Clinch letters and the champion trophy for every team, by owner. Follows the official results live. */
export function usePlayoffBadges(): Map<string, PlayoffBadge> {
  const [rows, setRows] = useState<ResultRow[]>([]);

  const load = useCallback(async () => {
    const { data } = await supabase
      .from("weekly_results")
      .select("week, home_owner, away_owner, home_score, away_score, is_final")
      .eq("season", 2026)
      .order("week", { ascending: true });
    if (data) setRows(data as ResultRow[]);
  }, []);

  useEffect(() => {
    load();
    const channel = supabase.channel("standings-badges-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "weekly_results" }, load)
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [load]);

  return useMemo(() => {
    const finalWeeks = finalRegularSeasonWeeks(rows);
    const latestWeek = finalWeeks.length ? finalWeeks[finalWeeks.length - 1] : 0;
    if (latestWeek === 0) return new Map<string, PlayoffBadge>();
    const lines = standingsThroughWeek(PLAYOFF_TEAMS, rows, latestWeek);
    const bracket = buildBracket(seedField(lines).seeds, rows);
    return playoffBadges(lines, latestWeek, bracket);
  }, [rows]);
}
