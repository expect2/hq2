/**
 * Terminal OSC 8 clickable hyperlink formatter with control-character sanitization.
 */

const ASCII_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;

export function stripControlChars(value: string): string {
  return value.replace(ASCII_CONTROL_CHARS_RE, "");
}

/**
 * Returns true when stdout appears to be a terminal capable of rendering OSC 8 hyperlinks.
 * Respects `FORCE_HYPERLINK` (`1`/`true` forces on; `0`/`false` forces off), `NO_HYPERLINKS=1`,
 * and `TERM=dumb`. Always returns false when piped (`isTTY === false`) unless explicitly forced.
 */
export function supportsOsc8Hyperlinks(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = Boolean(process.stdout.isTTY),
): boolean {
  const force = env.FORCE_HYPERLINK?.trim().toLowerCase();
  if (force === "0" || force === "false") return false;
  if (force === "1" || force === "true") return true;

  if (!isTTY) return false;

  const noLinks = env.NO_HYPERLINKS?.trim().toLowerCase();
  if (noLinks === "1" || noLinks === "true") return false;

  const term = env.TERM?.trim().toLowerCase();
  if (term === "dumb") return false;

  return true;
}

export interface FormatOsc8LinkOptions {
  enabled?: boolean;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
}

/**
 * Formats a clickable OSC 8 hyperlink (`\x1b]8;;<url>\x07<label>\x1b]8;;\x07`) when enabled,
 * otherwise returns the sanitized plain URL. Strips ASCII control characters (`\x00-\x1f`, `\x7f`)
 * from both `url` and `label` to prevent terminal escape injection.
 */
export function formatOsc8Link(
  url: string,
  label?: string,
  opts?: FormatOsc8LinkOptions,
): string {
  const cleanUrl = stripControlChars(url);
  const enabled =
    opts?.enabled !== undefined
      ? opts.enabled
      : supportsOsc8Hyperlinks(opts?.env, opts?.isTTY);
  if (!enabled) return cleanUrl;
  const cleanLabel = stripControlChars(label !== undefined ? label : url) || cleanUrl;
  return `\x1b]8;;${cleanUrl}\x07${cleanLabel}\x1b]8;;\x07`;
}
