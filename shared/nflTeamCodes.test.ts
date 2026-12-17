import { describe, expect, it } from "vitest";
import { normalizeNFLTeamCode } from "./nflTeamCodes";

describe("normalizeNFLTeamCode", () => {
  it("uses JAC as the canonical Jaguars code", () => {
    expect(normalizeNFLTeamCode("JAX")).toBe("JAC");
    expect(normalizeNFLTeamCode("jac")).toBe("JAC");
  });

  it("normalizes the other upstream abbreviation variants", () => {
    expect(normalizeNFLTeamCode("KAN")).toBe("KC");
    expect(normalizeNFLTeamCode("WAS")).toBe("WSH");
  });

  it("uses LAR as the canonical Rams code, since nflverse's roster data uses bare LA", () => {
    expect(normalizeNFLTeamCode("LA")).toBe("LAR");
    // Confirm the Chargers' distinct code is left untouched -- LA is
    // ambiguous between the two LA teams in principle, but nflverse
    // consistently uses LAC for the Chargers, never bare LA.
    expect(normalizeNFLTeamCode("LAC")).toBe("LAC");
  });

  it("uses ARI as the canonical Cardinals code, covering both the AZ and ARZ variants", () => {
    // Reported by a user: Jeremiyah Love and Trey McBride (both Cardinals)
    // were showing an incorrect bye week, traced to a data source using
    // the bare 2-letter "AZ" -- distinct from the 3-letter "ARZ" variant
    // already covered.
    expect(normalizeNFLTeamCode("AZ")).toBe("ARI");
    expect(normalizeNFLTeamCode("ARZ")).toBe("ARI");
  });

  // Live Scoring looks a rostered player's matchup up in a map whose keys the
  // NFL matchups hook builds through this same function. The two sides used to
  // normalize through separate tables, and the hook's covered only five of
  // these variants -- so a Kansas City player, stored on a roster as KAN, found
  // no entry and showed no opponent. Keep both sides on this one function.
  it("maps every upstream variant Live Scoring and the matchups hook must agree on", () => {
    for (const [variant, canonical] of [
      ["JAX", "JAC"], ["KAN", "KC"], ["TAM", "TB"], ["ARZ", "ARI"],
      ["AZ", "ARI"], ["WAS", "WSH"], ["WSN", "WSH"], ["OAK", "LV"], ["LA", "LAR"],
    ] as Array<[string, string]>) {
      expect(normalizeNFLTeamCode(variant), variant).toBe(canonical);
    }
  });

  // makeSlotPlayer now stores the normalized code on the player, and three
  // call sites still normalize it again when reading game status. That is only
  // safe while no alias maps to another alias.
  it("is idempotent, so normalizing an already-normalized code is a no-op", () => {
    for (const code of ["JAC", "KC", "TB", "ARI", "WSH", "LV", "LAR", "LAC", "BUF"]) {
      expect(normalizeNFLTeamCode(normalizeNFLTeamCode(code)), code).toBe(normalizeNFLTeamCode(code));
    }
  });

  it("handles the untrimmed and lowercase codes a local table would have missed", () => {
    expect(normalizeNFLTeamCode(" kan ")).toBe("KC");
    expect(normalizeNFLTeamCode("jax")).toBe("JAC");
    expect(normalizeNFLTeamCode(undefined)).toBe("");
    expect(normalizeNFLTeamCode(null)).toBe("");
  });
});
