declare const __HQ2_BUILD_ID__: string | undefined;

/**
 * Shared build fingerprint injected by `scripts/build.ts` into both `dist/hq2d.mjs`
 * and `dist/cli.mjs` so the TUI detects when it is connected to a background daemon
 * from a different/older build (review 640).
 */
export const HQ2_BUILD_ID: string =
  typeof __HQ2_BUILD_ID__ === "string" && __HQ2_BUILD_ID__.trim().length > 0
    ? __HQ2_BUILD_ID__
    : "dev";
