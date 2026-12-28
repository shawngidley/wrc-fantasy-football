import type { Tank01Stats } from "./scoringEngine";

export type KickerPlayType = "fg" | "xp";
export type KickerPlayOutcome = "made" | "missed";

export type KickerPlayEvent = {
  playerName: string;
  type: KickerPlayType;
  outcome: KickerPlayOutcome;
  yards: number | null;
  text: string;
  /**
   * Identifies this exact play (ESPN play id, or its text plus which repeat of
   * that text it is) so that repeats of an identical play are not collapsed.
   * Named playKey, not key, because groupKickerEventsForDisplay in
   * client/src/lib/espnKickerEvents.ts emits a React `key` built from these
   * events and the two are unrelated. Optional because callers (and a good
   * many tests) build KickerPlayEvent literals directly; the parser always
   * sets it.
   */
  playKey?: string;
};

type EspnPlay = {
  id?: string | number;
  text?: string;
  type?: { text?: string };
  start?: { yardsToEndzone?: number };
  /** Abbreviation of the team whose drive (and so whose kicker) this play belongs to. */
  driveTeam?: string;
};

function normalName(name: string): string {
  return name.toLowerCase().replace(/[^a-z]/g, "");
}

function parseKickerName(raw: string): string {
  return raw.trim().replace(/\./g, ". ").replace(/\s+/g, " ");
}

export function parseEspnKickerEvents(summary: unknown): KickerPlayEvent[] {
  const root = summary as { drives?: { previous?: Array<{ team?: { abbreviation?: string }; plays?: EspnPlay[] }> }; plays?: EspnPlay[] };
  // The same play can be listed in both arrays, so repeats are dropped -- but
  // only TRUE repeats. Two real kicks can read byte-identically: a kicker who
  // makes two field goals of the same distance with the same center and holder
  // produces the same play text twice. That is not a rarity -- 2 of the 12
  // games on Sunday 2026-11-15 contained one (B.Aubrey's two 52-yarders in
  // SF @ DAL, C.Ryland's two 49-yarders in LAR @ ARI). Keying on text alone
  // silently dropped the second kick, and this parser feeds official scoring
  // in server/weeklyResultsFinalize.ts, not only the live display, so the
  // dropped kick cost real points in the standings.
  //
  // A play is therefore identified by its ESPN play id, or, failing that, by
  // its text plus how many times that same text occurred earlier in the SAME
  // array. Counting per array is what keeps the cross-array dedup honest: each
  // array can only contribute as many copies of a given text as it actually
  // holds, so the result is the larger of the two counts rather than their sum.
  //
  // Observed live (summary?event=401873065, 2026-11-16): `plays` is absent
  // from the payload entirely and every one of the 126 `drives.previous[]`
  // plays carried a unique id, so the id branch is the live path and the
  // text-count branch is the fallback for a payload that omits ids.
  const sources: EspnPlay[][] = [
    root.plays ?? [],
    (root.drives?.previous ?? []).flatMap(drive =>
      (drive.plays ?? []).map(play => ({ ...play, driveTeam: drive.team?.abbreviation }))),
  ];
  const seen = new Set<string>();
  const events: KickerPlayEvent[] = [];
  // ESPN sometimes folds a blocked field goal that was returned for a touchdown
  // into one play ("D.Jackson 54 Yd Return of Blocked Field Goal") that names the
  // returner, not the kicker, and gives no kick distance. Those are held here and
  // resolved after the loop, once we know which kicker the kicking team used.
  const kickerNamesByTeam = new Map<string, Set<string>>();
  const blockedReturns: { play: EspnPlay; text: string; playKey: string }[] = [];

  for (const source of sources) {
    const textCounts = new Map<string, number>();
    for (const play of source) {
      const text = play.text?.trim() ?? "";
      const nth = textCounts.get(text) ?? 0;
      textCounts.set(text, nth + 1);
      const playKey = play.id != null && String(play.id) !== "" ? `id:${play.id}` : `text:${text}#${nth}`;
      const type = play.type?.text?.toLowerCase() ?? "";
      // A kick wiped out by a penalty ("... is GOOD, NULLIFIED by Penalty ... - No Play.")
      // never happened, and the re-kick is its own play, so skip it. Without
      // this the nullified kick counted as a real made or missed kick: 14 such
      // plays in 2026 weeks 1-15, 11 of them made field goals, worth about 31
      // points of credit for kicks that officially never took place -- and the
      // re-kick was scored as well, so the kicker was paid twice.
      //
      // Scoped to a kick the penalty WIPED OUT. A penalty that is DECLINED
      // leaves the kick standing ("... is GOOD, ... Penalty on SEA-E.Jones,
      // Leverage, declined.") and there are 31 of those, so the guard must not
      // reach them. Both halves are load-bearing: the nullified field goals say
      // "NULLIFIED by Penalty", while a nullified extra point and the one
      // nullified block say only "- No Play."
      if (/\bno play\b|\bnullified\b/i.test(text)) continue;
      // A blocked field goal is a missed attempt, so it takes the same -2 at
      // 49 yards or less as any other miss. ESPN writes it as
      // "C.Santos 23 yard field goal is BLOCKED (I.Rodgers), Center-..." under
      // type "Blocked Field Goal"; before this the word after "is" matched
      // nothing in the alternation, so the play produced NO event at all and
      // the kicker was never charged.
      // The kicker's name is anchored to the start of a SENTENCE, not the start
      // of the play text. ESPN prefixes a kick with any eligibility report on
      // that down -- "R.Hainsey reported in as eligible.  C.Little 50 yard
      // field goal is GOOD, ..." -- which happens in the heavy formations used
      // at the goal line and at the end of a half. A leading `.+?` swallowed
      // that whole sentence into the name, so the event came out belonging to
      // "R. Hainsey reported in as eligible. C. Little", matched no kicker, and
      // the kick scored nothing: Cam Little showed 8.5 rather than 13.5 in week
      // 16 while the FG 2/2 badge, which comes from the provider's own totals
      // rather than from these plays, still counted it.
      //
      // The skip to that sentence boundary is greedy, so the LAST one before
      // the kick wins. A play can carry several: "...sacked at DEN 6 for -13
      // yards. FUMBLES, RECOVERED by PIT-T.Watt at DEN -3. TOUCHDOWN.
      // C.Boswell extra point is GOOD". Stopping at the first boundary that
      // fits captured "TOUCHDOWN. C.Boswell" as the name.
      //
      // Checked against all 883 distinct field-goal play texts of weeks 1-16:
      // this matches every one of them, and changes the name on exactly the
      // three carrying such a prefix. Yardage and outcome are untouched
      // everywhere.
      const fgMatch = text.match(/(?:[\s\S]*\.\s|^)\s*([A-Za-z][A-Za-z'’.\-]*(?:\s+[A-Za-z][A-Za-z'’.\-]*)?)\s+(\d+)\s+yard field goal is\s+(good|no good|missed|blocked)/i);
      if (fgMatch && (type.includes("field goal") || /field goal/i.test(text))) {
        const event: KickerPlayEvent = {
          playerName: parseKickerName(fgMatch[1]),
          type: "fg",
          outcome: fgMatch[3].toLowerCase() === "good" ? "made" : "missed",
          yards: Number(fgMatch[2]),
          text,
          playKey,
        };
        if (!seen.has(playKey)) { seen.add(playKey); events.push(event); }
        if (play.driveTeam) {
          const names = kickerNamesByTeam.get(play.driveTeam) ?? new Set<string>();
          names.add(event.playerName);
          kickerNamesByTeam.set(play.driveTeam, names);
        }
        continue;
      }
      if (/blocked field goal/i.test(type) && /return of blocked field goal/i.test(text)) {
        blockedReturns.push({ play, text, playKey });
        continue;
      }
      // Same sentence anchoring as the field goal pattern above, and for a
      // stronger reason: ESPN almost never gives an extra point a play of its
      // own. It appends it to the touchdown -- "(Shotgun) T.Lawrence pass short
      // middle to A.Abdullah for 7 yards, TOUCHDOWN. C.Little extra point is
      // GOOD, Center-R.Matiscik, ..." -- so a name anchored to the start of the
      // text captured the entire touchdown description and matched no kicker.
      // Nearly every extra point in the season was being parsed into an event
      // that belonged to nobody.
      //
      // This does not move any score by itself: calculateWrcKickerPoints takes
      // extra points from the provider's xpMade/xpAttempts whenever they are
      // present, which is the case everywhere these events are scored. What it
      // changes is that a MISSED extra point now reaches the kicker's chips,
      // and that kickers stop carrying phantom events under a name built out of
      // a touchdown description.
      const xpMatch = text.match(/(?:[\s\S]*\.\s|^)\s*([A-Za-z][A-Za-z'’.\-]*(?:\s+[A-Za-z][A-Za-z'’.\-]*)?)\s+(?:extra point|pat)\s+is\s+(good|no good|missed)/i);
      if (xpMatch && (type.includes("extra point") || /extra point|\bpat\b/i.test(text))) {
        const event: KickerPlayEvent = {
          playerName: parseKickerName(xpMatch[1]),
          type: "xp",
          outcome: xpMatch[2].toLowerCase() === "good" ? "made" : "missed",
          yards: null,
          text,
          playKey,
        };
        if (!seen.has(playKey)) { seen.add(playKey); events.push(event); }
      }
    }
  }

  // Attribute each blocked and returned kick to the kicking team's kicker when
  // the team used exactly one (anything else would be a guess). The distance is
  // worked out from the line of scrimmage: yards to the end zone plus 18, the
  // constant that best matched every kick this season with a stated distance.
  for (const { play, text, playKey } of blockedReturns) {
    const names = play.driveTeam ? kickerNamesByTeam.get(play.driveTeam) : undefined;
    const toEndzone = play.start?.yardsToEndzone;
    if (!names || names.size !== 1 || typeof toEndzone !== "number") continue;
    if (seen.has(playKey)) continue;
    seen.add(playKey);
    events.push({ playerName: Array.from(names)[0], type: "fg", outcome: "missed", yards: toEndzone + 18, text, playKey });
  }
  return events;
}

export function matchesKickerEvent(eventPlayerName: string, fullPlayerName: string): boolean {
  const event = normalName(eventPlayerName);
  const full = normalName(fullPlayerName);
  if (!event || !full) return false;
  if (event === full) return true;
  const fullParts = fullPlayerName.toLowerCase().replace(/\./g, "").split(/\s+/).filter(Boolean);
  const surname = fullParts[fullParts.length - 1] ?? "";
  return event.startsWith(fullParts[0]?.[0] ?? "") && event.endsWith(normalName(surname));
}

export function getKickerEventsForPlayer(events: KickerPlayEvent[], fullPlayerName: string): KickerPlayEvent[] {
  return events.filter(event => matchesKickerEvent(event.playerName, fullPlayerName));
}

export function calculateWrcKickerPoints(events: KickerPlayEvent[], rawStats?: Tank01Stats): number {
  // FG scoring genuinely needs ESPN's play-by-play events, since the WRC
  // distance-based formula (0.1/yard + bonus for 60+/65+) requires each
  // individual kick's exact yardage -- Tank01's box score only gives
  // aggregate fgMade/fgAttempts, not per-kick distance.
  const fgPoints = events
    .filter(event => event.type === "fg")
    .reduce((total, event) => {
      if (event.outcome === "missed") return total + ((event.yards ?? 0) <= 49 ? -2 : 0);
      const yards = event.yards ?? 0;
      const bonus = yards >= 65 ? 2 : yards >= 60 ? 1 : 0;
      return total + yards * 0.1 + bonus;
    }, 0);

  // XP scoring is always a flat +1 made / -2 missed regardless of any
  // distance-like variable, so it doesn't need play-by-play text parsing
  // at all -- and relying on it was the actual bug here: ESPN's exact
  // wording for an XP play doesn't always match the parser's regex,
  // silently dropping that play from the events array entirely (with no
  // error, since an empty match just means "no XP events found" rather
  // than "XP data is missing"). Tank01's structured xpMade/xpAttempts is
  // reliable and needs no parsing, so prefer it whenever available.
  let xpPoints: number;
  if (rawStats?.Kicking?.xpMade !== undefined || rawStats?.Kicking?.xpAttempts !== undefined) {
    const xpMade = Number(rawStats.Kicking.xpMade ?? 0);
    const xpAttempts = Number(rawStats.Kicking.xpAttempts ?? 0);
    const xpMissed = Math.max(0, xpAttempts - xpMade);
    xpPoints = xpMade * 1 + xpMissed * -2;
  } else {
    xpPoints = events
      .filter(event => event.type === "xp")
      .reduce((total, event) => total + (event.outcome === "made" ? 1 : -2), 0);
  }

  return Math.round((fgPoints + xpPoints) * 10) / 10;
}
