import { SCHEDULE_2026 } from "../client/src/lib/scheduleData2026";
import { AUTO_RIVALRY_WEEK, planAutoRivalryGames } from "../shared/autoRivalry";
import { supabaseAdmin } from "./supabaseAdmin";
import { sendSms } from "./twilioSms";

let inFlight: Promise<number> | null = null;

/**
 * Makes sure every owner who never chose a rivalry game has one in week 14, the
 * last week of the regular season. Safe to call as often as you like: it only
 * adds rows for teams that have none, does nothing before week 14, and does
 * nothing once week 14 is final (a row added then would never be paid).
 * Concurrent calls in one server share a single run.
 */
export function ensureAutoRivalryGames(season: number, currentWeek: number): Promise<number> {
  if (currentWeek < AUTO_RIVALRY_WEEK) return Promise.resolve(0);
  if (!inFlight) {
    inFlight = run(season).finally(() => { inFlight = null; });
  }
  return inFlight;
}

async function run(season: number): Promise<number> {
  const schedule = SCHEDULE_2026.find(entry => entry.week === AUTO_RIVALRY_WEEK && entry.type === "regular");
  if (!schedule) return 0;

  const { data: finalRows, error: finalError } = await supabaseAdmin.from("weekly_results")
    .select("id").eq("season", season).eq("week", AUTO_RIVALRY_WEEK).eq("is_final", true).limit(1);
  if (finalError) throw new Error("Unable to check whether week 14 is final.");
  if (finalRows && finalRows.length > 0) return 0;

  const [{ data: teams, error: teamsError }, { data: existing, error: existingError }] = await Promise.all([
    supabaseAdmin.from("teams").select("id, owner, name, phone_number, sms_trade_notifications"),
    supabaseAdmin.from("rivalry_games").select("team_id").eq("season", season),
  ]);
  if (teamsError || !teams) throw new Error("Unable to load teams for automatic rivalry games.");
  if (existingError) throw new Error("Unable to load rivalry games.");

  const planned = planAutoRivalryGames(
    schedule.matchups,
    new Map(teams.map(team => [team.owner as string, team.id as string])),
    new Set((existing ?? []).map(row => row.team_id as string)),
  );
  if (planned.length === 0) return 0;

  // ON CONFLICT DO NOTHING against rivalry_games' UNIQUE (team_id, season),
  // rather than a plain insert. Two things make a plain insert wrong here:
  // a multi-row INSERT is all-or-nothing, so one team declaring a rivalry game
  // between the read above and this write would fail the WHOLE batch; and this
  // function runs from a public query any page load can hit, so two serverless
  // instances in week 14 routinely plan the same rows at the same time and one
  // of them loses. Either way the throw would propagate out of the weekly
  // finalizer and abort the whole week-14 finalization.
  //
  // The returned rows are the ones this call actually inserted -- a row skipped
  // because it already existed is not returned -- which is also what the texts
  // below have to be driven off, so nobody is told twice.
  const { data: inserted, error: insertError } = await supabaseAdmin.from("rivalry_games")
    .upsert(
      planned.map(row => ({ ...row, week: AUTO_RIVALRY_WEEK, season })),
      { onConflict: "team_id,season", ignoreDuplicates: true },
    )
    .select("team_id, opponent_team_id");
  if (insertError) throw new Error(`Unable to add the automatic rivalry games: ${insertError.message}`);
  const rows = (inserted ?? []) as Array<{ team_id: string; opponent_team_id: string }>;
  if (rows.length === 0) return 0;
  console.log(`[autoRivalryGames] week ${AUTO_RIVALRY_WEEK}: added ${rows.length} automatic rivalry game row(s).`);

  // The opponent is told they are in a rivalry game, honouring the same
  // trade-text opt-in and phone number a declared one uses. The wording says
  // "has been set" rather than "has declared", because nobody declared it --
  // the league assigned it to the owner who never picked one. Awaited so a
  // serverless function cannot end before the texts go out.
  const teamById = new Map(teams.map(team => [team.id as string, team]));
  for (const row of rows) {
    const team = teamById.get(row.team_id);
    const opponent = teamById.get(row.opponent_team_id);
    if (!team || !opponent || !opponent.sms_trade_notifications || !opponent.phone_number) continue;
    await sendSms(
      opponent.phone_number as string,
      `🏈 WRC Fantasy: ${team.name} never picked a Rivalry Game, so this week's game against you has been set as theirs!`,
    ).catch(error => console.error("[autoRivalryGames] SMS notification failed:", error));
  }
  return rows.length;
}
