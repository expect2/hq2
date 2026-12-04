/**
 * Tiny dependency-free fuzzy matcher for the command palette.
 *
 * `fuzzyScore(query, text)` returns `null` when `query` is not a (case-insensitive) subsequence of
 * `text`, otherwise a score where higher is better. Bonuses: contiguous runs, matches at word
 * starts (after space / `/` / `-` / `_` / `:` / `#` / `.` or camelCase humps), a match at index 0,
 * and an exact substring hit; small penalty for leading gap and total length.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const t = text.toLowerCase();

  let qi = 0;
  let score = 0;
  let prevMatch = -2;
  let firstMatch = -1;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] !== q[qi]) continue;
    if (firstMatch < 0) firstMatch = ti;
    let s = 1;
    if (prevMatch === ti - 1) s += 4;
    if (ti === 0) s += 6;
    else if (isBoundary(text, ti)) s += 5;
    score += s;
    prevMatch = ti;
    qi++;
  }
  if (qi < q.length) return null;
  const sub = t.indexOf(q);
  if (sub >= 0) score += 8 + (sub === 0 ? 6 : isBoundary(text, sub) ? 3 : 0);
  score -= Math.min(firstMatch, 10) * 0.5;
  score -= t.length * 0.01;
  return score;
}

function isBoundary(text: string, i: number): boolean {
  if (i <= 0) return true;
  const prev = text[i - 1]!;
  const cur = text[i]!;
  if (/[\s/\-_:#.·()[\]]/.test(prev)) return true;
  return prev === prev.toLowerCase() && cur !== cur.toLowerCase();
}

/**
 * Filters + ranks `items` by `fuzzyScore` against `getText(item)`. With an empty query the input
 * order is preserved. Stable for equal scores.
 */
export function fuzzyFilter<T>(items: readonly T[], query: string, getText: (item: T) => string): T[] {
  if (!query.trim()) return [...items];
  const scored: { item: T; score: number; idx: number }[] = [];
  items.forEach((item, idx) => {
    const score = fuzzyScore(query, getText(item));
    if (score !== null) scored.push({ item, score, idx });
  });
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return scored.map((s) => s.item);
}
