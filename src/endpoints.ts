import { z } from "zod";

// Read-only GET (and one POST) wrappers over the discovery / analytics / resolve
// API. One row per endpoint; `{name}` segments in `path` are filled from args,
// every other arg goes to the query string (or JSON body for POST).

export type EndpointTool = {
  name: string;
  title: string;
  description: string;
  path: string;
  method?: "GET" | "POST";
  input: z.ZodRawShape;
  // Non-idempotent (fresh result each call) — default true.
  idempotent?: boolean;
};

const num = (def: number, max = 50) =>
  z.number().int().min(1).max(max).optional().describe(`how many results (default ${def}, max ${max})`);
const page = z.number().int().min(1).optional().describe("1-based page (default 1)");
const code = z.string().min(2).describe("DVD code, case-insensitive, e.g. SSIS-001");
const idolId = z.string().min(1).describe("performer id from javinfo-idols, e.g. yua-mikami");
const windowDays = (def: number, min = 1, max = 365) =>
  z.number().int().min(min).max(max).optional().describe(`rolling window in days, ${min}-${max} (default ${def})`);

export const ENDPOINT_TOOLS: EndpointTool[] = [
  // --- performers ---------------------------------------------------------
  {
    name: "javinfo-idols",
    title: "javinfo: search performers",
    description:
      "Search 100k+ performers by romanized or Japanese name / alias (full search; javinfo-suggest only prefix-matches). Returns id, name, nameJa, tags. Use the id with javinfo-idol or the javinfo-idol-* analytics tools.",
    path: "/idols",
    input: { q: z.string().min(1).describe("performer name, e.g. Yua Mikami or 三上悠亜"), num: num(10), page },
  },
  {
    name: "javinfo-idol",
    title: "javinfo: performer profile",
    description: "One performer's profile: names, aliases, birthday/age, debut, height, measurements, cup, birthplace, tags.",
    path: "/idols/{id}",
    input: { id: idolId },
  },
  {
    name: "javinfo-idol-stats",
    title: "javinfo: performer career stats",
    description:
      "Career numbers: works (largest single-source count, with worksBySource), first/last release, releases in last 90d, avg rating (0-10, javlibrary), studio count, top genres/studios, star power 0-100.",
    path: "/analytics/idols/{id}/stats",
    input: { id: idolId },
  },
  {
    name: "javinfo-idol-timeline",
    title: "javinfo: performer release timeline",
    description: "Releases per month for one performer, plus debut, peak month and longest gap in days.",
    path: "/analytics/idols/{id}/timeline",
    input: { id: idolId },
  },
  {
    name: "javinfo-idol-costars",
    title: "javinfo: performer co-stars",
    description: "Performers who most often appear alongside this one, ranked by shared titles.",
    path: "/analytics/idols/{id}/costars",
    input: { id: idolId, num: num(15) },
  },
  {
    name: "javinfo-idol-ohlc",
    title: "javinfo: performer candles",
    description:
      "OHLC candles of cumulative releases (NOT money/views) per day/week/month; switches to measured star power once 2+ daily snapshots exist (see `metric` in the response).",
    path: "/analytics/idols/{id}/ohlc",
    input: {
      id: idolId,
      bucket: z.enum(["day", "week", "month"]).optional().describe("candle size (default week)"),
    },
  },
  {
    name: "javinfo-leaderboard",
    title: "javinfo: performer leaderboard",
    description: "Top performers over a window by releases, rating or momentum (this window vs the previous one).",
    path: "/analytics/leaderboard",
    input: {
      metric: z.enum(["releases", "rating", "momentum"]).optional().describe("rank by (default releases)"),
      windowDays: windowDays(90, 7),
      num: num(20, 100),
    },
  },
  {
    name: "javinfo-market",
    title: "javinfo: release market",
    description: "Weekly release volume across the catalogue plus genres with the largest % change in release count (current half of the window vs previous).",
    path: "/analytics/market",
    input: {
      weeks: z.number().int().min(2).max(52).optional().describe("weeks of history (default 12)"),
      movers: z.number().int().min(1).max(50).optional().describe("genre gainers/losers to return (default 10)"),
    },
  },

  // --- discovery ----------------------------------------------------------
  {
    name: "javinfo-trending",
    title: "javinfo: trending titles",
    description: "What's hot: recent titles ranked by recency × rating × metadata completeness. Optional genre filter.",
    path: "/discover/trending",
    input: { windowDays: windowDays(30), genre: z.string().optional().describe("genre filter, e.g. Creampie"), num: num(20) },
  },
  {
    name: "javinfo-underrated",
    title: "javinfo: underrated titles",
    description: "Hidden gems: well-rated older titles, ranked by rating, age and metadata completeness.",
    path: "/discover/underrated",
    input: {
      minAgeDays: z.number().int().min(30).max(3650).optional().describe("minimum title age in days (default 365)"),
      num: num(20),
    },
  },
  {
    name: "javinfo-similar",
    title: "javinfo: more like this",
    description: "Titles most similar to a code (cast, genres, studio, series, label, runtime, recency). Returns the seed too.",
    path: "/discover/similar/{code}",
    input: { code, num: num(12) },
  },
  {
    name: "javinfo-suggest",
    title: "javinfo: autocomplete",
    description: "Prefix typeahead over codes, performers, tags and studios for partial input. Feed the result to javinfo-search / -movie / -idol.",
    path: "/discover/suggest",
    input: { q: z.string().min(1).describe("partial input, e.g. mik or SSIS-0"), num: num(8, 20) },
  },
  {
    name: "javinfo-duel",
    title: "javinfo: this-or-that pair",
    description: "Two titles for an A/B pick. Same seed gives the same pair while the candidate pool (newest titles) is unchanged; omitted seed = today's date, so pass a new seed for a different pair.",
    path: "/discover/duel",
    input: {
      seed: z.string().optional().describe("any string; same seed = same pair (default: today's date)"),
      genre: z.string().optional().describe("genre filter for both sides"),
      performer: z.string().optional().describe("performer name featured on both sides"),
    },
  },
  {
    name: "javinfo-calendar",
    title: "javinfo: release calendar",
    description: "Releases bucketed by day between two dates (YYYY-MM-DD). Defaults to today through +30 days, which can exceed the output cap; prefer a range of a week or so.",
    path: "/discover/calendar",
    input: {
      from: z.string().optional().describe("start date YYYY-MM-DD"),
      to: z.string().optional().describe("end date YYYY-MM-DD"),
    },
  },
  {
    name: "javinfo-genres",
    title: "javinfo: genre counts",
    description: "Genres with title counts (r18 index, raw labels, not alias-folded). For recent-release tag trends use javinfo-tags.",
    path: "/discover/genres",
    input: { num: num(60, 200) },
  },
  {
    name: "javinfo-tags",
    title: "javinfo: trending tags",
    description: "Most common tags among recent releases in a window.",
    path: "/discover/tags",
    input: { windowDays: windowDays(30), num: num(30, 100) },
  },
  {
    name: "javinfo-studios",
    title: "javinfo: top studios",
    description: "Studios ranked by release count in a window.",
    path: "/discover/studios",
    input: { windowDays: windowDays(365, 30, 3650), num: num(30, 100) },
  },
  {
    name: "javinfo-studio",
    title: "javinfo: studio catalogue",
    description: "One studio's titles, newest first. Name must match exactly (get it from javinfo-studios or a movie's maker).",
    path: "/discover/studios/{name}",
    input: { name: z.string().min(1).describe("studio name, e.g. S1 NO.1 STYLE"), num: num(20), page },
  },
  {
    name: "javinfo-series",
    title: "javinfo: series catalogue",
    description: "One series' titles, newest first. Name must match exactly (from a movie's series field).",
    path: "/discover/series/{name}",
    input: { name: z.string().min(1).describe("series name"), num: num(20), page },
  },
  {
    name: "javinfo-pick",
    title: "javinfo: filtered random",
    description:
      "Random DMM+FANZA titles as compact cards, filterable by genre / performer / studio. javinfo-random is the same pool unfiltered, as full records.",
    path: "/discover/random",
    input: {
      genre: z.string().optional(),
      performer: z.string().optional(),
      studio: z.string().optional(),
      num: num(10),
    },
    idempotent: false,
  },
  {
    name: "javinfo-for-you",
    title: "javinfo: recommendations",
    description:
      "Recommendations built from this account's own recent searches (shared by all its API keys). Returns `basis` (queries/tags used) so the pick is explainable.",
    path: "/discover/for-you",
    input: { num: num(20), lookback: z.number().int().min(1).max(100).optional().describe("recent searches to learn from (default 20)") },
    idempotent: false,
  },
  {
    name: "javinfo-catalogue-stats",
    title: "javinfo: catalogue size",
    description: "Document counts per index (r18, javdatabase, javlibrary, javbus, missav, idols).",
    path: "/discover/stats",
    input: {},
  },

  // --- resolve ------------------------------------------------------------
  {
    name: "javinfo-resolve",
    title: "javinfo: resolve a code",
    description:
      "Normalize any spelling of a code (ssis1, SSIS-001, ssis00001) and check it across all 5 indexes: canonical code, spelling variants tried, which indexes have it, OG image link. Use javinfo-movie for metadata. Code lookup only, not title/actress text.",
    path: "/resolve/{code}",
    input: { code },
  },
  {
    name: "javinfo-resolve-batch",
    title: "javinfo: resolve many codes",
    description: "Resolve 1-100 codes at once (deduped). Use for checking a list or cleaning up filenames.",
    path: "/resolve/batch",
    method: "POST",
    input: { codes: z.array(z.string().min(1)).min(1).max(100).describe("codes to resolve") },
  },
  {
    name: "javinfo-compare",
    title: "javinfo: compare two titles",
    description: "Two titles side by side with shared cast/genres/studio and a 0-1 similarity score.",
    path: "/resolve/compare",
    input: { a: code, b: code },
  },
  {
    name: "javinfo-provenance",
    title: "javinfo: field sources",
    description:
      "Field-by-field merge across sources: the chosen value, which source it came from, confidence, and every source's value (candidates, winner included).",
    path: "/resolve/provenance/{code}",
    input: { code },
  },
  {
    name: "javinfo-streams",
    title: "javinfo: availability",
    description:
      "Media availability for a code: playback type (hls/magnet/sample/none), magnet count, HLS master + variants, subtitles, uncensored flag. For local playback use javinfo-open.",
    path: "/resolve/streams/{code}",
    input: { code },
  },
];

/** Splits args into the filled path and the remaining query/body params. */
export function buildRequest(
  tool: Pick<EndpointTool, "path">,
  args: Record<string, unknown>,
): { path: string; rest: Record<string, unknown> } {
  const rest = { ...args };
  const path = tool.path.replace(/\{(\w+)\}/g, (_, k) => {
    const v = String(rest[k] ?? "");
    // "", "." and ".." would be normalized away by URL and hit another route.
    if (/^\.*$/.test(v)) throw new Error(`invalid ${k}: ${JSON.stringify(v)}`);
    delete rest[k];
    return encodeURIComponent(v);
  });
  for (const k of Object.keys(rest)) if (rest[k] === undefined) delete rest[k];
  return { path, rest };
}

// ponytail: 20k-char ceiling keeps one call from flooding the model's context;
// callers narrow the query if they hit it. Notice goes first so the model
// knows the JSON below is cut off before it tries to read it as complete.
const MAX_TEXT = 20_000;
export function capText(json: unknown): string {
  const text = JSON.stringify(json) ?? "null";
  return text.length <= MAX_TEXT
    ? text
    : `[TRUNCATED: first ${MAX_TEXT} of ${text.length} chars; the JSON below is incomplete. Lower num/page if the tool has them, or narrow the query.]\n${text.slice(0, MAX_TEXT)}`;
}
