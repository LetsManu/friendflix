// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { JellyfinError } from '../media/setup.js';
import { MediaSetupError } from '../media/types.js';
import { TIMEOUT_MS, unscoredAmong, unscoredPage, type UnscoredItem } from './serverApi.js';
import { MAX_RATINGS_SENT, type RatingSent, type RatingsState } from './store.js';

export type { RatingsState } from './store.js';

/**
 * The age ratings a move repairs before its id check (`verify`; stage 2 "The move" 8; Ferrofin issue 827). Ferrofin's adoption runs
 * Jellyfin 12.2's rating routine once on a database from Jellyfin below 12.2: it sets every item's stored score
 * (`InheritedParentalRatingValue`) from the item's OWN `OfficialRating` only. An episode or season without a rating of its own loses
 * the score of its series (a custom rating without an official one loses its score too) until a scan walks it again. The rating limits
 * filter lists, search and counts on that score: kids profiles (which block unrated series) lose the episodes of allowed shows, a capped
 * grown-up sees the episodes of shows above the cap.
 *
 * The repair finds them with the admin key (`HasParentalRating=false`: the items whose stored score is empty) and refreshes each
 * series (or film) concerned in the *Neu einlesen* mode `scan` (`POST /Items/{id}/Refresh`, its subtree walked: the scan scores every
 * item through its parent chain). Each tick reads the items without a score page by page for DETECT_MS (a pass that does not end
 * goes on from there the next tick: `from`), then keeps at most MAX_OUTSTANDING refreshes in flight. `done` once a pass finds none
 * left: one read within a tick, or two in a row that took several ticks (a refresh finishing meanwhile shifts the pages, so one such
 * pass may skip a row). The tick before the id check waits until then. While refreshes are under way, a page the server answers late
 * (or with a 5xx) stalls the tick; MAX_STALLS in a row fail the move.
 *
 * What a refresh does not change is not a fault of the move and is left alone: an item whose own official rating does not resolve to
 * a score, the episodes of a series without a rating (they have none to inherit). A series whose unrated children keep lacking its
 * score after MAX_SENDS refreshes (RETRY_AFTER_MS apart) fails the move (`ratings_unrepaired`); so does a refresh the server refuses
 * MAX_ERRORS times in a row. A custom rating that a refresh does not score (it does not resolve) is given up after one.
 */

/** a repair that cannot finish (the move fails with this code) */
export class RatingsFailed extends Error {
  constructor(readonly code: 'ratings_unrepaired') { super(`media move failed: ${code}`); }
}

/** the detection pass of one tick (the pages and the series lookups) as a whole; the call in flight at the end finishes within its 5 s */
export const DETECT_MS = 20_000;
/** items per page; a pass ends after MAX_ROWS at the latest (a server whose pages never end) */
const PAGE = 1_000;
const MAX_ROWS = 1_000_000;
/** refreshes in flight at once (Ferrofin works its refresh queue one after another): a refresh sent is waited for RETRY_AFTER_MS */
export const MAX_OUTSTANDING = 20;
export const RETRY_AFTER_MS = 20 * 60_000;
/** refreshes of a series that must clear (then `ratings_unrepaired`); a custom rating's single refresh */
export const MAX_SENDS = 3;
/** refusals of one refresh in a row (then `ratings_unrepaired`) */
export const MAX_ERRORS = 3;
/** ticks in a row whose pages the server did not answer while refreshes ran (then that failure) */
export const MAX_STALLS = 30;
/** refreshes sent at once (each within the client's 15 s deadline) */
export const SEND_PARALLEL = 8;
/** one tick at worst: the pass, the call in flight at its end (serverApi.ts TIMEOUT_MS), the refreshes (15 s each, SEND_PARALLEL at once) */
export const REPAIR_TICK_WORST_S = DETECT_MS / 1000 + TIMEOUT_MS / 1000 + Math.ceil(MAX_OUTSTANDING / SEND_PARALLEL) * 15;

/**
 * whether a move from this Jellyfin version needs the repair: below 12.2 (the database lacks 12.2's rating routine, so Ferrofin runs it on
 * adoption); an unknown version too
 */
export function ratingsNeeded(version: string | null | undefined): boolean {
  const m = /^v?([0-9]{1,4})\.([0-9]{1,4})/.exec(version ?? '');
  if (!m) return true;
  const major = Number(m[1]), minor = Number(m[2]);
  return major < 12 || (major === 12 && minor < 2);
}

/** a failure that may be a server busy with its refreshes (unreachable, a deadline, a 5xx): the tick stalls instead of failing */
function transient(e: unknown): boolean {
  if (e instanceof MediaSetupError) return e.code === 'unreachable' || (e.code === 'unexpected' && /^http_5\d\d$/.test(e.detail ?? ''));
  if (e instanceof JellyfinError) return e.status >= 500;
  return e instanceof TypeError || (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'));
}

/**
 * The series and films to refresh (id → whether it must clear), from the items without a score from `from` on, until `until`; `end`
 * when the pass read them all, `next` where the next tick goes on. Per row: a film or series with a custom rating (the adoption scored only official ones); a season or episode with a
 * custom rating, or with no rating of its own whose series has a score (it must clear) or a custom rating, gives its series. A season or
 * episode whose own official rating left it without a score, or whose series has none, is as a fresh scan would leave it.
 */
async function detect(f: typeof fetch, base: string, key: string, from: number, until: number): Promise<{ targets: Map<string, boolean>; end: boolean; next: number }> {
  const targets = new Map<string, boolean>();
  const add = (id: string, must: boolean) => targets.set(id, (targets.get(id) ?? false) || must);
  /** the series without a score met so far (by id: whether it has a custom rating); a series not among them has one */
  const unscoredSeries = new Map<string, boolean>();
  const looked = new Set<string>();
  for (let start = from; start < MAX_ROWS; start += PAGE) {
    // at least one page a tick: every tick moves the pass on
    if (start > from && Date.now() >= until) return { targets, end: false, next: start };
    const page = await unscoredPage(f, base, key, start, PAGE);
    const children: UnscoredItem[] = [];
    for (const r of page) {
      if (r.type === 'Series') { unscoredSeries.set(r.id, r.custom); looked.add(r.id); }
      if (r.type === 'Movie' || r.type === 'Series') { if (r.custom) add(r.id, false); continue; }
      if (!r.seriesId) continue;
      if (r.custom) add(r.seriesId, false);
      else if (!r.official) children.push(r);
    }
    // which of their series have no score (a series on a later page, or none at all here: asked, 100 at a time)
    const ask = [...new Set(children.map((c) => c.seriesId!))].filter((id) => !looked.has(id));
    for (let i = 0; i < ask.length; i += 100) {
      if (Date.now() >= until) return { targets, end: false, next: start };
      const chunk = ask.slice(i, i + 100);
      for (const s of await unscoredAmong(f, base, key, chunk)) if (s.type === 'Series') unscoredSeries.set(s.id, s.custom);
      for (const id of chunk) looked.add(id);
    }
    for (const c of children) {
      const custom = unscoredSeries.get(c.seriesId!);
      if (custom === undefined) add(c.seriesId!, true);
      else if (custom) add(c.seriesId!, false);
    }
    if (page.length < PAGE) return { targets, end: true, next: 0 };
  }
  return { targets, end: true, next: 0 };
}

const age = (s: RatingSent, now: number): number => now - Date.parse(s.at);
/** a custom rating whose one refresh did not score it (and nothing it must clear): it does not resolve, as a fresh scan would leave it */
const givenUp = (s: RatingSent | undefined, must: boolean, now: number): boolean => s !== undefined && !must && !s.must && s.n >= 1 && age(s, now) >= RETRY_AFTER_MS;

/**
 * One tick of the repair against the managed server (`base`, the copied admin `key`): detect, then refresh what is due through `refresh`
 * (the media seam's `refreshItem(id, 'scan')`). Returns the state to keep; throws RatingsFailed, or a failure that is not transient.
 */
export async function repairTick(f: typeof fetch, base: string, key: string, prev: RatingsState | undefined, refresh: (id: string) => Promise<void>): Promise<RatingsState> {
  const now = Date.now();
  const sent = new Map((prev?.sent ?? []).map((s) => [s.id, { ...s }]));
  const from = prev?.from ?? 0;
  /** where the pass stands (from, found, seen, quiet): carried over while it goes on */
  const pass = (o: Pick<RatingsState, 'from' | 'found' | 'seen' | 'quiet'>): Partial<RatingsState> => ({
    ...(o.from ? { from: o.from } : {}), ...(o.from && o.found ? { found: true as const } : {}), ...(o.from && o.seen?.length ? { seen: o.seen.slice(0, MAX_RATINGS_SENT) } : {}),
    ...(o.quiet ? { quiet: o.quiet } : {}),
  });
  const state = (o: Partial<RatingsState>): RatingsState => ({ sent: [...sent.values()].slice(0, MAX_RATINGS_SENT), ...o });
  let found: Awaited<ReturnType<typeof detect>>;
  try {
    found = await detect(f, base, key, from, now + DETECT_MS);
  } catch (e) {
    // a server busy with the refreshes sent may answer late: that stalls; before any (a server not answering at all) the phase's
    // own retries apply (mediaserver/move.ts MAX_RETRIES)
    if (!transient(e) || !prev?.sent.length) throw e;
    const stalls = (prev.stalls ?? 0) + 1;
    if (stalls >= MAX_STALLS) throw e;
    return state({ ...pass(prev), stalls });
  }
  const { targets, end, next: cursor } = found;
  const live = [...targets].filter(([id, must]) => !givenUp(sent.get(id), must, now));
  // the pass so far (it may have begun in an earlier tick): what it found, and whether anything is left to do
  const seen = new Set([...(from > 0 ? prev?.seen ?? [] : []), ...targets.keys()]);
  const passFound = (from > 0 && prev?.found === true) || live.length > 0;
  // a pass that ended: what it did not find is repaired (or gone)
  if (end) for (const id of [...sent.keys()]) if (!seen.has(id)) sent.delete(id);
  if (end && !passFound) {
    const quiet = (prev?.quiet ?? 0) + 1;
    return from === 0 || quiet >= 2 ? state({ done: true }) : state({ quiet });
  }
  const position = end ? {} : pass({ from: cursor, found: passFound ? true : undefined, seen: [...seen], quiet: prev?.quiet });

  // refreshes in flight (sent within RETRY_AFTER_MS, not yet found repaired); a series whose last refresh had its time and that still
  // lacks the score is refreshed again, MAX_SENDS times at most
  const outstanding = [...sent.values()].filter((x) => x.n > 0 && age(x, now) < RETRY_AFTER_MS).length;
  const due: string[] = [];
  for (const [id, must] of live) {
    const s = sent.get(id);
    if (s && s.n > 0 && age(s, now) < RETRY_AFTER_MS) continue;
    if (s && s.n >= MAX_SENDS) throw new RatingsFailed('ratings_unrepaired');
    if (s) s.must = s.must || must;
    due.push(id);
  }
  const batch = due.slice(0, Math.max(0, MAX_OUTSTANDING - outstanding));
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < batch.length) {
      const id = batch[next++]!;
      const s = sent.get(id) ?? { id, n: 0, at: new Date(now).toISOString(), must: targets.get(id) ?? false };
      try {
        await refresh(id);
        sent.set(id, { id, n: s.n + 1, at: new Date(Date.now()).toISOString(), must: s.must });
      } catch (e) {
        // gone since the pass (deleted): nothing to repair
        if (e instanceof JellyfinError && e.status === 404) { sent.delete(id); continue; }
        const err = (s.err ?? 0) + 1;
        sent.set(id, { ...s, err });
        if (err >= MAX_ERRORS) {
          failed = true;
          throw new RatingsFailed('ratings_unrepaired');
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SEND_PARALLEL, batch.length) }, worker));
  return state(position);
}
