/**
 * Curated musician callsign pool (73 unique lowercase single-word handles).
 * Allocated deterministically: always picks the first currently-inactive callsign
 * so Vercel Board actor profiles stay compact and memorable across runs.
 */
export const GRATEFUL_DEAD_CALLSIGNS = [
  "jerry",
  "bobby",
  "phil",
  "pigpen",
  "mickey",
  "kreutz",
  "keith",
  "donna",
  "brent",
  "vince",
  "hornsby",
  "tc",
  "hunter",
  "barlow",
  "owsley",
  "merl",
] as const;

export const JAZZ_CALLSIGNS = [
  "miles",
  "trane",
  "monk",
  "mingus",
  "dizzy",
  "bird",
  "herbie",
  "wayne",
  "evans",
  "ella",
  "chet",
  "sonny",
  "ornette",
  "sunra",
  "pharoah",
  "alice",
  "dolphy",
  "clifford",
  "cannonball",
  "wes",
  "grant",
  "mccoy",
  "elvin",
  "blakey",
  "roach",
  "horace",
  "morgan",
  "freddie",
  "dexter",
  "nina",
  "billie",
  "rahsaan",
  "jaco",
  "chick",
] as const;

export const BOSSA_NOVA_CALLSIGNS = [
  "jobim",
  "joao",
  "astrud",
  "elis",
  "baden",
  "milton",
  "caetano",
  "gil",
  "gal",
  "vinicius",
  "toquinho",
  "valle",
  "airto",
  "flora",
  "hermeto",
  "egberto",
  "chico",
  "jorge",
  "rita",
] as const;

export const BEATLES_CALLSIGNS = ["john", "paul", "george", "ringo"] as const;

export const DEFAULT_CALLSIGN_POOL: readonly string[] = [
  ...GRATEFUL_DEAD_CALLSIGNS,
  ...JAZZ_CALLSIGNS,
  ...BOSSA_NOVA_CALLSIGNS,
  ...BEATLES_CALLSIGNS,
];

/**
 * Picks the first inactive callsign from `pool` (or a custom user-configured pool).
 * Falls back to `<base>-2`, `<base>-3`, ... if every callsign in the pool is currently active.
 */
export function allocateCallsign(
  activeNames: Iterable<string>,
  customPool?: readonly string[],
): string {
  const pool =
    customPool && customPool.length > 0
      ? customPool
          .map((s) => sanitizeAgentName(s))
          .filter((s): s is string => s.length > 0)
      : DEFAULT_CALLSIGN_POOL;

  const used = new Set<string>();
  for (const name of activeNames) {
    used.add(name.toLowerCase());
  }

  for (const candidate of pool) {
    if (!used.has(candidate.toLowerCase())) {
      return candidate;
    }
  }

  // Fallback when all 73 names are simultaneously active
  let suffix = 2;
  while (true) {
    for (const candidate of pool) {
      const numbered = `${candidate}-${suffix}`;
      if (!used.has(numbered.toLowerCase())) {
        return numbered;
      }
    }
    suffix += 1;
  }
}

export function sanitizeAgentName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function sanitizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}
