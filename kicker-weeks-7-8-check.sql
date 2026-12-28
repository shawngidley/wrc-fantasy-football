-- ===========================================================================
-- Weeks 7 and 8 kicker shortfall: READ-ONLY CHECK
-- ===========================================================================
-- Two made field goals were dropped by the parser bug fixed in 0a586e2,
-- because ESPN prefixed the play text with an eligibility report:
--
--   wk 7  GB @ DET   J.Bates   22 yd made  -> Jake Bates    is short 2.2
--   wk 8  CLE @ PIT  C.Boswell 20 yd made  -> Chris Boswell is short 2.0
--
-- A stored weekly score is only wrong if that kicker was STARTED. Run this
-- whole file in the Supabase SQL editor. It changes nothing.
-- ===========================================================================

-- 1. Was either kicker in a starting lineup that week?
--    Lineups carry forward: a team's lineup for week N is its most recent
--    saved lineup with week <= N, which is what distinct on picks here.
with wk7 as (
  select distinct on (team_id, slot) team_id, slot, player_name, is_bench, week
  from lineups where season = 2026 and week <= 7
  order by team_id, slot, week desc
),
wk8 as (
  select distinct on (team_id, slot) team_id, slot, player_name, is_bench, week
  from lineups where season = 2026 and week <= 8
  order by team_id, slot, week desc
)
select 7 as nfl_week, t.name as team, l.slot, l.player_name, l.is_bench,
       l.week as lineup_saved_in_week
from wk7 l join teams t on t.id = l.team_id
where l.player_name ilike '%bates%'
union all
select 8, t.name, l.slot, l.player_name, l.is_bench, l.week
from wk8 l join teams t on t.id = l.team_id
where l.player_name ilike '%boswell%'
order by nfl_week, team;

-- READ THE RESULT:
--   no rows, or is_bench = true  -> nothing to correct for that week. Stop.
--   a row with is_bench = false  -> that team's stored score is short.

-- 2. The stored results for those weeks, so you can see which game is affected.
select wr.week, ht.name as home_team, wr.home_score,
       at.name as away_team, wr.away_score, wr.is_final
from weekly_results wr
join teams ht on ht.id = wr.home_team_id
join teams at on at.id = wr.away_team_id
where wr.season = 2026 and wr.week in (7, 8)
order by wr.week, home_team;

-- 3. What the league median was that week, since a 2.2 or 2.0 bump can also
--    flip a median win even when it does not flip the head-to-head.
select week,
       percentile_cont(0.5) within group (order by score) as league_median
from (
  select week, home_score as score from weekly_results
    where season = 2026 and is_final = true and week in (7, 8)
  union all
  select week, away_score from weekly_results
    where season = 2026 and is_final = true and week in (7, 8)
) s
group by week order by week;

-- ===========================================================================
-- CORRECTION -- only run this part if step 1 showed is_bench = false.
-- Replace <TEAM NAME> with the team from step 1, and run ONE of the two
-- statements per affected game, depending on whether that team was home or
-- away. 2.2 is the week 7 Bates figure; use 2.0 for week 8 Boswell.
-- ===========================================================================

-- update weekly_results set home_score = home_score + 2.2
--   where season = 2026 and week = 7
--     and home_team_id = (select id from teams where name = '<TEAM NAME>');

-- update weekly_results set away_score = away_score + 2.2
--   where season = 2026 and week = 7
--     and away_team_id = (select id from teams where name = '<TEAM NAME>');

-- ===========================================================================
-- AFTER any update, rebuild standings from the corrected results. Do NOT edit
-- team_standings by hand: wins, league-median wins and streaks are all derived.
--
--   curl -H "Authorization: Bearer $CRON_SECRET" \
--        https://wrcfantasyfootball.com/api/scheduled/standings-recompute
--
-- Then re-run step 2 above and check the standings page.
--
-- Note: player_weekly_stats.wrc_pts does not need touching. It carries no
-- field goal points for kickers at all, and matchup scoring never reads it.
-- ===========================================================================
