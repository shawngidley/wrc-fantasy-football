import { describe, expect, it, vi } from "vitest";
import { collectEspnGameExtras, fetchBoxScoreBodies, type ActiveGame, type FetchLike } from "./liveScoringFetch";

// The hook's own normalizer, as injected in production.
const normalizeAbv = (abv: string): string => {
  const map: Record<string, string> = { kan: "kc", kc: "kc", tam: "tb", tb: "tb", arz: "ari", ari: "ari", jax: "jac", jac: "jac", was: "wsh", wsh: "wsh" };
  const lo = abv.toLowerCase();
  return (map[lo] ?? lo).toUpperCase();
};

const tick = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const ok = (json: unknown): { ok: boolean; json: () => Promise<unknown> } => ({ ok: true, json: async () => json });
const notOk = { ok: false, json: async () => ({}) };

/** Two dates, four games, each with one made field goal and one D/ST touchdown. */
const GAMES: ActiveGame[] = [
  { gameDate: "20261225", home: "KC", away: "DEN" },
  { gameDate: "20261225", home: "DAL", away: "PHI" },
  { gameDate: "20261226", home: "BUF", away: "NYJ" },
  { gameDate: "20261226", home: "SF", away: "LAR" },
];

const scoreboardFor = (games: ActiveGame[]) => ({
  events: games.map((g, i) => ({
    id: `evt-${g.away}-${g.home}`,
    competitions: [{ competitors: [
      { homeAway: "home", team: { abbreviation: g.home } },
      { homeAway: "away", team: { abbreviation: g.away } },
    ] }],
    _i: i,
  })),
});

const summaryFor = (home: string, yards: number) => ({
  scoringPlays: [{
    id: `sp-${home}`, type: { text: "Interception Return Touchdown" },
    text: `A.Defender 30 Yd Interception Return (K.Kicker Kick)`,
    team: { abbreviation: home }, scoringType: { name: "touchdown" },
  }],
  drives: { previous: [{ team: { abbreviation: home }, plays: [
    { id: `fg-${home}`, type: { text: "Field Goal Good" }, text: `K.Kicker ${yards} yard field goal is GOOD, Center-C.Snap, Holder-H.Hold.` },
  ] }] },
});

/** Fake transport with per-game delays chosen so completion order != input order. */
function makeFetch(opts: { failSummaryFor?: string; delays?: Record<string, number> } = {}): { fetchFn: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetchFn: FetchLike = async (url: string) => {
    calls.push(url);
    if (url.startsWith("/api/espn/scoreboard")) {
      const date = url.split("dates=")[1];
      return ok(scoreboardFor(GAMES.filter(g => g.gameDate === date)));
    }
    const eventId = url.split("event=")[1];
    const game = GAMES.find(g => `evt-${g.away}-${g.home}` === eventId)!;
    await tick(opts.delays?.[game.home] ?? 0);
    if (opts.failSummaryFor === game.home) throw new Error("ESPN summary timed out");
    return ok(summaryFor(game.home, 40 + GAMES.indexOf(game)));
  };
  return { fetchFn, calls };
}

describe("collectEspnGameExtras", () => {
  // The guarantee the whole parallel change rests on.
  it("gives identical results at concurrency 1 and concurrency 4", async () => {
    // Inverted delays so that at concurrency 4 the games finish back to front.
    const delays = { KC: 40, DAL: 30, BUF: 20, SF: 0 };
    const serial = await collectEspnGameExtras(GAMES, { fetchFn: makeFetch({ delays }).fetchFn, normalizeAbv, concurrency: 1 });
    const parallel = await collectEspnGameExtras(GAMES, { fetchFn: makeFetch({ delays }).fetchFn, normalizeAbv, concurrency: 4 });
    expect(parallel).toEqual(serial);
    // And it really did collect something, so the comparison is not of two empties.
    expect(serial.events).toHaveLength(4);
    expect(Object.keys(serial.defenseTouchdowns).sort()).toEqual(["BUF", "DAL", "DEN", "KC", "LAR", "NYJ", "PHI", "SF"]);
    expect(serial.events.map(e => e.yards)).toEqual([40, 41, 42, 43]);
  });

  it("asks for one scoreboard per date and one summary per game", async () => {
    const { fetchFn, calls } = makeFetch();
    await collectEspnGameExtras(GAMES, { fetchFn, normalizeAbv, concurrency: 4 });
    expect(calls.filter(u => u.includes("/scoreboard")).sort()).toEqual([
      "/api/espn/scoreboard?dates=20261225", "/api/espn/scoreboard?dates=20261226",
    ]);
    expect(calls.filter(u => u.includes("/summary"))).toHaveLength(4);
  });

  // The bug the try/catch move fixes: this used to lose the rest of the date.
  it("one failing summary costs only that game, not the others on its date", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { fetchFn } = makeFetch({ failSummaryFor: "KC" });
      const out = await collectEspnGameExtras(GAMES, { fetchFn, normalizeAbv, concurrency: 4 });
      // KC/DEN is lost; DAL/PHI shares its date and must survive.
      expect(out.defenseTouchdowns.KC).toBeUndefined();
      expect(out.defenseTouchdowns.DEN).toBeUndefined();
      expect(out.defenseTouchdowns.DAL).toBe(1);
      expect(out.defenseTouchdowns.PHI).toBe(0);
      expect(out.events).toHaveLength(3);
    } finally { warn.mockRestore(); }
  });

  it("drops only that date's games when its scoreboard fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fetchFn: FetchLike = async (url: string) => {
        if (url.includes("dates=20261225")) return notOk;
        if (url.startsWith("/api/espn/scoreboard")) return ok(scoreboardFor(GAMES.filter(g => g.gameDate === "20261226")));
        const game = GAMES.find(g => `evt-${g.away}-${g.home}` === url.split("event=")[1])!;
        return ok(summaryFor(game.home, 40));
      };
      const out = await collectEspnGameExtras(GAMES, { fetchFn, normalizeAbv, concurrency: 4 });
      expect(out.defenseTouchdowns.KC).toBeUndefined();
      expect(out.defenseTouchdowns.BUF).toBe(1);
      expect(out.events).toHaveLength(2);
    } finally { warn.mockRestore(); }
  });

  it("skips a game whose summary is not ok without touching the rest", async () => {
    const fetchFn: FetchLike = async (url: string) => {
      if (url.startsWith("/api/espn/scoreboard")) {
        const date = url.split("dates=")[1];
        return ok(scoreboardFor(GAMES.filter(g => g.gameDate === date)));
      }
      if (url.includes("evt-PHI-DAL")) return notOk;
      const game = GAMES.find(g => `evt-${g.away}-${g.home}` === url.split("event=")[1])!;
      return ok(summaryFor(game.home, 40));
    };
    const out = await collectEspnGameExtras(GAMES, { fetchFn, normalizeAbv, concurrency: 4 });
    expect(out.defenseTouchdowns.DAL).toBeUndefined();
    expect(out.events).toHaveLength(3);
  });

  it("returns empty for no games, and makes no requests", async () => {
    const { fetchFn, calls } = makeFetch();
    expect(await collectEspnGameExtras([], { fetchFn, normalizeAbv })).toEqual({ events: [], defenseTouchdowns: {} });
    expect(calls).toEqual([]);
  });
});

describe("fetchBoxScoreBodies", () => {
  const ids = ["g1", "g2", "g3", "g4"];
  const url = (id: string) => `/api/tank01/getNFLBoxScore?gameID=${id}`;

  it("gives identical results at concurrency 1 and concurrency 4", async () => {
    const make = (): FetchLike => async u => {
      const id = u.split("gameID=")[1];
      await tick({ g1: 30, g2: 20, g3: 10, g4: 0 }[id] ?? 0);
      return ok({ body: { playerStats: { [id]: { longName: id } } } });
    };
    const serial = await fetchBoxScoreBodies(ids, url, { fetchFn: make(), concurrency: 1 });
    const parallel = await fetchBoxScoreBodies(ids, url, { fetchFn: make(), concurrency: 4 });
    expect(parallel).toEqual(serial);
    expect(serial.map(r => r?.gameId)).toEqual(ids);
  });

  it("one failing box score does not drop the others", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fetchFn: FetchLike = async u => {
        const id = u.split("gameID=")[1];
        if (id === "g2") throw new Error("Tank01 timed out");
        if (id === "g3") return notOk;
        return ok({ body: { playerStats: { [id]: {} } } });
      };
      const out = await fetchBoxScoreBodies(ids, url, { fetchFn, concurrency: 4 });
      expect(out.map(r => r?.gameId ?? null)).toEqual(["g1", null, null, "g4"]);
    } finally { warn.mockRestore(); }
  });

  it("treats a body-less response as an empty body rather than a failure", async () => {
    const fetchFn: FetchLike = async () => ok({});
    const out = await fetchBoxScoreBodies(["g1"], url, { fetchFn });
    expect(out).toEqual([{ gameId: "g1", body: {} }]);
  });
});
