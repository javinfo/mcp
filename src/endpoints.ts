import { mkdirSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { resolveArtifactPrune, resolveArtifactsDir } from "./config.js";

// Read-only GET (and one POST) wrappers over the discovery / analytics / resolve
// API. One row per endpoint; `{name}` segments in `path` are filled from args,
// every other arg goes to the query string (or JSON body for POST). These
// endpoints identify their subject with a `q` query param (not a path segment),
// so `queryFrom` names the tool arg that is sent as `q` — the model keeps the
// domain-specific name (`id`, `code`, `name`).

export type EndpointTool = {
  name: string;
  title: string;
  description: string;
  path: string;
  method?: "GET" | "POST";
  // Tool arg to send as the `q` query param (set when the endpoint has no path param).
  queryFrom?: "id" | "code" | "name";
  // Tool arg → exact API query param name, for params whose API name is not
  // LLM-friendly (`range` reads as a window, `windowDays` says what it is).
  queryRename?: Record<string, string>;
  // Post-processing before the 20k text cap. Drop blobs the model cannot read
  // (resolve's share-card markup) or compact oversized lists (calendar's
  // full-record-per-release days).
  transform?: (json: any) => any;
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

// Big API answers (calendar days with full records, long OHLC series, deep pages)
// are written in full to <artifact>/<slug>/<tool>.json rather than cut at the
// output cap. The model gets a small digest plus a path its file/grep/jq tool can
// read, so nothing is lost and no tool ever returns half a JSON document.
// Resolved per write: config.toml `artifacts_dir` (shared with the CLI) wins over
// the default, and an env var wins over both.
const artifactRoot = () => resolveArtifactsDir();

// Longest slug we will put on disk: a query lifted verbatim into a filename must
// not be able to hit the OS limit (ENAMETOOLONG) and fail the tool call.
const SLUG_MAX = 120;

/**
 * Filesystem-safe slug. Everything model-supplied goes through here, so the
 * result is allowlisted ([a-z0-9._-] only, so no `/`, `\`, NUL), never starts
 * with a dot (`.`, `..`, `..foo` cannot become current/parent dir or a hidden
 * file) and never long enough to break the filesystem.
 */
function safeSlug(raw: unknown, fallback: string): string {
  // "" must fall back too — `??` alone does not catch an empty string.
  const raw_ = raw === undefined || raw === null ? "" : String(raw);
  const slug = raw_
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^\.+/, "");
  if (!slug || /^\.+$/.test(slug) || /^_+$/.test(slug)) return fallback;
  return slug.length > SLUG_MAX ? slug.slice(0, SLUG_MAX) : slug;
}

/**
 * Every artifact write is confined to <artifacts_dir>/<slug>/…: resolve both
 * sides and refuse anything that climbs out. Slug sanitation already blocks
 * traversal — this is the belt-and-braces check all writes go through.
 */
function assertInsideRoot(target: string): string {
  const root = resolve(artifactRoot());
  const prefix = root.endsWith(sep) ? root : root + sep;
  const resolved = resolve(target);
  if (!resolved.startsWith(prefix))
    throw new Error(`refusing to write outside the artifacts dir: ${resolved}`);
  return resolved;
}

/** Create <root>/<slug> 0700 after the containment check; returns the directory. */
function makeArtifactDir(dir: string): string {
  const root = resolve(artifactRoot());
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const target = assertInsideRoot(dir);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  return target;
}

function slugFor(args: Record<string, unknown>): string {
  let stem: string;
  if (args.a !== undefined || args.b !== undefined) {
    // compare: two subjects must not share (and clobber) one `latest` file.
    stem = `${safeSlug(args.a, "a")}_vs_${safeSlug(args.b, "b")}`;
  } else if (Array.isArray(args.codes)) {
    // resolve-batch: a different set of codes is a different result.
    stem = `batch_${args.codes.length}_${safeSlug(args.codes[0], "empty")}`;
  } else {
    const id = [args.code, args.id, args.name, args.q, args.seed].find((v) => v != null && String(v).trim() !== "");
    const range = args.from || args.to ? `${args.from ?? "start"}_${args.to ?? "now"}` : null;
    stem = safeSlug(id, range ? safeSlug(range, "latest") : "latest");
  }
  // Page 2 of a listing must not overwrite page 1's spill.
  const page = typeof args.page === "number" && args.page > 1 ? `_p${Math.trunc(args.page)}` : "";
  // Compound stems (a_vs_b, batch_N_code) can add up past the filename budget.
  return `${stem.length > SLUG_MAX ? stem.slice(0, SLUG_MAX) : stem}${page}`;
}

// Artifacts accumulate (a card is ~800 KB), so every write opportunistically
// prunes: drop entries older than the TTL, then keep only the newest N. Only
// <root>/<slug>/<file> with a known extension is touched — never other files a
// shared artifacts_dir might hold. Throttled, and failures never break a tool.
const ARTIFACT_EXTS = new Set([".json", ".png", ".jpg", ".jpeg", ".svg"]);
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;
let lastPruneAt = 0;

export function pruneArtifacts(
  opts: { root?: string; ttlHours?: number; maxFiles?: number; now?: number } = {},
): { removed: number; kept: number } {
  const root = opts.root ?? artifactRoot();
  const now = opts.now ?? Date.now();
  // Only pay for the config.toml read when the caller left a knob to the host
  // policy; callers/tests passing both must not touch ~/.config/javinfo.
  const cfg =
    opts.ttlHours === undefined || opts.maxFiles === undefined
      ? resolveArtifactPrune()
      : { ttlHours: 0, maxFiles: 0 };
  const ttlHours = opts.ttlHours ?? cfg.ttlHours;
  const maxFiles = opts.maxFiles ?? cfg.maxFiles;

  const files: { file: string; dir: string; mtime: number }[] = [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return { removed: 0, kept: 0 };
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!ARTIFACT_EXTS.has(extname(name).toLowerCase())) continue;
      const file = join(dir, name);
      try {
        const st = statSync(file);
        if (st.isFile()) files.push({ file, dir, mtime: st.mtimeMs });
      } catch {
        // vanished mid-scan — nothing to do
      }
    }
  }

  let removed = 0;
  const drop = (f: { file: string }) => {
    try {
      rmSync(f.file, { force: true });
      removed++;
    } catch {
      // permissions — leave it
    }
  };

  let survivors = files;
  if (ttlHours > 0) {
    const cutoff = now - ttlHours * 3_600_000;
    survivors = [];
    for (const f of files) {
      if (f.mtime < cutoff) drop(f);
      else survivors.push(f);
    }
  }
  if (maxFiles > 0 && survivors.length > maxFiles) {
    const newestFirst = [...survivors].sort((a, b) => b.mtime - a.mtime);
    for (const f of newestFirst.slice(maxFiles)) drop(f);
    survivors = newestFirst.slice(0, maxFiles);
  }

  // Drop directories the pruning emptied (best-effort; non-empty ones stay).
  // Nothing was removed → nothing can be empty → skip the syscalls entirely.
  if (removed > 0) {
    for (const dir of new Set(files.map((f) => f.dir))) {
      try {
        rmdirSync(dir);
      } catch {
        // still has files — expected
      }
    }
  }
  return { removed, kept: survivors.length };
}

function maybePruneArtifacts() {
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  try {
    pruneArtifacts({ now });
  } catch {
    // pruning is housekeeping; never fail the tool call over it
  }
}

// Deterministic per (slug, tool) so repeats overwrite instead of piling up files.
// `stem` overrides the file name for payloads that need their own slot (a full
// calendar next to the compacted one).
function writeArtifact(
  toolName: string,
  args: Record<string, unknown>,
  text: string,
  opts: { stem?: string } = {},
): string {
  const dir = join(artifactRoot(), slugFor(args));
  makeArtifactDir(dir);
  const file = assertInsideRoot(join(dir, `${opts.stem ?? toolName.replace(/^javinfo-/, "")}.json`));
  writeFileSync(file, text, { mode: 0o600 });
  maybePruneArtifacts();
  return file;
}

const clipStr = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max)}…`);

// The digest goes back inline, so it is bounded: a huge payload must not build a
// digest that is itself larger than the cap the digest exists to stay under.
const DIGEST_MAX_DEPTH = 3;
const DIGEST_MAX_KEYS = 30;
const DIGEST_MAX_STR = 160;

// Enough structure for the model to know what it is missing and where to look.
function digest(json: any, depth = 0): any {
  const keysOf = (o: object) => Object.keys(o).slice(0, DIGEST_MAX_KEYS);
  if (Array.isArray(json)) {
    if (depth >= DIGEST_MAX_DEPTH) return `array[${json.length}]`;
    return { type: "array", length: json.length, first: digest(json[0], depth + 1) };
  }
  if (json && typeof json === "object") {
    if (depth >= DIGEST_MAX_DEPTH) return `object{${keysOf(json).join(",")}}`;
    const entries = Object.entries(json);
    const shown = entries.slice(0, DIGEST_MAX_KEYS);
    const shape: Record<string, unknown> = {};
    const firstOfEachArray: Record<string, unknown> = {};
    for (const [k, v] of shown) {
      if (Array.isArray(v)) {
        shape[k] = `array[${v.length}]`;
        if (v.length) firstOfEachArray[k] = digest(v[0], depth + 1);
      } else if (v && typeof v === "object") shape[k] = `object{${keysOf(v).join(",")}}`;
      else if (typeof v === "string") shape[k] = clipStr(v, DIGEST_MAX_STR);
      else shape[k] = v;
    }
    const out: Record<string, unknown> = { type: "object", keys: keysOf(json), shape };
    if (Object.keys(firstOfEachArray).length) out.firstOfEachArray = firstOfEachArray;
    if (entries.length > shown.length) out._omittedKeys = entries.length - shown.length;
    return out;
  }
  if (typeof json === "string") return clipStr(json, DIGEST_MAX_STR);
  return json;
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** A read hint that matches the payload's real top-level shape, shell-quoted. */
function peekHint(json: unknown, file: string): string {
  const quoted = shellQuote(file);
  const jqPath = (k: string) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? `.${k}` : `.[${JSON.stringify(k)}]`);
  if (Array.isArray(json)) return `jq '.[0]' ${quoted}`;
  if (json && typeof json === "object") {
    const arrayKey = Object.keys(json).find((k) => Array.isArray((json as any)[k]) && (json as any)[k].length);
    if (arrayKey) return `jq ${shellQuote(`${jqPath(arrayKey)}[0]`)} ${quoted}`;
    if (Object.keys(json).length) return `jq 'keys' ${quoted}`;
  }
  return `head -c 2000 ${quoted}`;
}

export function fitText(toolName: string, args: Record<string, unknown>, json: unknown): string {
  const text = JSON.stringify(json) ?? "null";
  if (text.length <= MAX_TEXT) return text;
  try {
    const file = writeArtifact(toolName, args, text);
    // True bytes on disk, not chars: the model picks a read strategy from this.
    const spill = { path: file, bytes: Buffer.byteLength(text, "utf8"), chars: text.length };
    const header = [
      `[FULL RESULT ON DISK: ${text.length} chars (${spill.bytes} bytes), over the ${MAX_TEXT} inline cap — nothing was dropped]`,
      `path: ${file}`,
      `Read or grep that file for the complete JSON (e.g. ${peekHint(json, file)}). The digest below is a summary.`,
      ``,
      ``,
    ].join("\n");
    // The notice must fit too: fall back to the bare location if the digest is
    // still too big for the payload it summarises.
    for (const payload of [{ spilled: spill, digest: digest(json) }, { spilled: spill }]) {
      const notice = `${header}${JSON.stringify(payload)}`;
      if (notice.length <= MAX_TEXT) return notice;
    }
    return `${header}${JSON.stringify({ spilled: spill })}`.slice(0, MAX_TEXT);
  } catch {
    // Cannot write (read-only tmp): fall back to truncating as before.
    return capText(json);
  }
}

// /discover/calendar returns full records for every release of every day in the
// range (hundreds per day) — far past the 20k inline cap. Keep a per-day digest
// inline and the untouched payload on disk so the harness can still read it all.
const CAL_SAMPLE = 20;
function compactCalendar(json: any) {
  if (!json || typeof json !== "object") return json;
  const days: any[] = Array.isArray(json.days) ? json.days : [];
  const build = (sample: number, titleMax: number) => ({
    ...json,
    note: `days summarise the first ${sample} releases as code+title; the full payload (every release, every day) is at \`full\`; javinfo-movie for one record`,
    days: days.map((d: any) => ({
      date: d?.date,
      count: d?.count,
      releases: (Array.isArray(d?.releases) ? d.releases : []).slice(0, sample).map((r: any) => {
        const title = r?.title ?? r?.titleJa ?? null;
        return {
          code: r?.code,
          title: typeof title === "string" && titleMax ? clipStr(title, titleMax) : title,
        };
      }),
    })),
  });

  // The compact view is what the model reads inline, so it must fit the cap on
  // its own: a 30-day range overflows even a 20-release sample. Shrink the
  // per-day sample, then clip titles, until it fits — leave room for `full`.
  const budget = MAX_TEXT - 512;
  const caps: { sample: number; titleMax: number }[] = [];
  for (let sample = CAL_SAMPLE; sample > 0; sample = Math.floor(sample / 2)) caps.push({ sample, titleMax: 0 });
  for (const titleMax of [120, 60, 30]) caps.push({ sample: 1, titleMax });

  let compact = build(1, 30);
  for (const cap of caps) {
    compact = build(cap.sample, cap.titleMax);
    if (JSON.stringify(compact).length <= budget) break;
  }
  if (JSON.stringify(compact).length > budget) {
    // Very long range with fat days: keep date + count, point at `full`.
    compact = {
      ...json,
      note: "days list date+count only; the full payload (every release, every day) is at `full`; javinfo-movie for one record",
      days: days.map((d: any) => ({ date: d?.date, count: d?.count })),
    } as any;
  }

  try {
    // Distinct stem on purpose: fitText may still spill the compacted view to
    // calendar.json, and it must never clobber this untouched payload.
    const full = writeArtifact("javinfo-calendar", { from: json.from, to: json.to }, JSON.stringify(json), {
      stem: "calendar-full",
    });
    return { ...compact, full };
  } catch {
    return compact;
  }
}

// /resolve embeds the share card as a base64 data URI (~1 MB). That is useless
// inline — it would blow the inline cap and the model cannot read pixels — but
// clients that render images can display the file. Decode it to
// <artifact>/<code>/card.<ext> and hand back the path plus a ready markdown image
// so the answer shows the card instead of a wall of base64.
// Only these formats are ever written, and the extension comes from this table —
// never from the model's string — so `card.format` cannot steer the path.
const CARD_FORMATS = new Map<string, string>([
  ["png", "png"],
  ["jpg", "jpeg"],
  ["jpeg", "jpeg"],
  ["svg", "svg"],
]);

function persistCard(json: any) {
  if (!json || typeof json !== "object" || !json.card) return json;
  const { card, ...rest } = json;
  const format = String(card.format || "png").toLowerCase();
  const meta = { format, mime: card.mime };
  const ext = CARD_FORMATS.get(format);
  if (!ext) return { ...rest, card: { ...meta, error: `unsupported card format: ${format}` } };
  try {
    const dataUri = String(card.dataUri || "");
    const comma = dataUri.indexOf(",");
    if (comma < 0) return { ...rest, card: { ...meta, error: "card had no data URI" } };
    const payload = dataUri.slice(comma + 1);
    const bytes = dataUri.slice(0, comma).includes(";base64")
      ? Buffer.from(payload, "base64")
      : Buffer.from(decodeURIComponent(payload), "utf8");
    // Keep the code filesystem-safe; "" / "." / ".." fall back instead of escaping.
    const subject = json.code != null && String(json.code).trim() !== "" ? json.code : json.input;
    const dir = join(artifactRoot(), safeSlug(subject, "card"));
    makeArtifactDir(dir);
    const file = assertInsideRoot(join(dir, `card.${ext}`));
    writeFileSync(file, bytes, { mode: 0o600 });
    maybePruneArtifacts();
    // CommonMark needs <> around a destination containing spaces or parens.
    const markdown = /[\s()]/.test(file) ? `![card](<${file}>)` : `![card](${file})`;
    return { ...rest, card: { ...meta, bytes: bytes.length, path: file, markdown } };
  } catch (err: any) {
    // A read-only or missing tmp dir must not fail the lookup.
    return { ...rest, card: { ...meta, error: `could not write card: ${err?.message || err}` } };
  }
}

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
    path: "/analytics/idols/stats",
    queryFrom: "id",
    input: { id: idolId },
  },
  {
    name: "javinfo-idol-timeline",
    title: "javinfo: performer release timeline",
    description: "Releases per month for one performer, plus debut, peak month and longest gap in days.",
    path: "/analytics/idols/timeline",
    queryFrom: "id",
    input: { id: idolId },
  },
  {
    name: "javinfo-idol-costars",
    title: "javinfo: performer co-stars",
    description: "Performers who most often appear alongside this one, ranked by shared titles.",
    path: "/analytics/idols/costars",
    queryFrom: "id",
    input: { id: idolId, num: num(15) },
  },
  {
    name: "javinfo-idol-ohlc",
    title: "javinfo: performer candles",
    description:
      "OHLC candles of cumulative releases (NOT money/views) per day/week/month; switches to measured star power once 2+ daily snapshots exist (see `metric` in the response).",
    path: "/analytics/idols/ohlc",
    queryFrom: "id",
    input: {
      id: idolId,
      // week is the API default but a full career overflows the 20k tool-output
      // cap, so the tool defaults to month; pass week/day with a lower limit.
      bucket: z
        .enum(["day", "week", "month"])
        .default("month")
        .describe("candle size (default month; at week/day narrow with limit)"),
      limit: z.number().int().min(10).max(2000).optional().describe("max candles (API default 500)"),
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
    queryRename: { windowDays: "range" },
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
    queryRename: { windowDays: "range" },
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
    path: "/discover/similar",
    queryFrom: "code",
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
    description:
      "Releases bucketed by day between two dates (YYYY-MM-DD, default today through +30 days). Each day carries the release count and the first 20 codes+titles only — full records would overflow the output cap; fetch details with javinfo-movie.",
    path: "/discover/calendar",
    input: {
      // The API validates `z.iso.date()`: a slashed or dotted date is a 400, so
      // reject it here with the format named instead of round-tripping.
      from: z.iso.date().optional().describe("start date YYYY-MM-DD"),
      to: z.iso.date().optional().describe("end date YYYY-MM-DD"),
    },
    transform: compactCalendar,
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
    queryRename: { windowDays: "range" },
  },
  {
    name: "javinfo-studios",
    title: "javinfo: top studios",
    description: "Studios ranked by release count in a window.",
    path: "/discover/studios",
    input: { windowDays: windowDays(365, 30, 3650), num: num(30, 100) },
    queryRename: { windowDays: "range" },
  },
  {
    name: "javinfo-studio",
    title: "javinfo: studio catalogue",
    description: "One studio's titles, newest first. Name must match exactly (get it from javinfo-studios or a movie's maker).",
    path: "/discover/studios",
    queryFrom: "name",
    input: { name: z.string().min(1).describe("studio name, e.g. S1 NO.1 STYLE"), num: num(20), page },
  },
  {
    name: "javinfo-series",
    title: "javinfo: series catalogue",
    description: "One series' titles, newest first. Name must match exactly (from a movie's series field).",
    path: "/discover/series",
    queryFrom: "name",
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
      censored: z
        .enum(["censored", "uncensored"])
        .optional()
        .describe("pool: censored (r18/DMM, default) or uncensored (javbus)"),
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
      "Normalize any spelling of a code (ssis1, SSIS-001, ssis00001) and check it across all 5 indexes: canonical code, spelling variants tried, which indexes have it, OG image link. Use javinfo-movie for metadata. Code lookup only, not title/actress text. Also renders the share card to card.path and card.markdown — when the client can show images, reply with that markdown image (e.g. ![card](/tmp/javinfo/ssis-001/card.png)) so the user sees the card itself, not base64.",
    path: "/resolve",
    queryFrom: "code",
    transform: persistCard,
    input: {
      code,
      format: z
        .enum(["png", "jpg", "svg"])
        .optional()
        .describe("share card image format (default png; svg is smallest and scalable)"),
    },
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
    path: "/resolve/provenance",
    queryFrom: "code",
    input: { code },
  },
  {
    name: "javinfo-streams",
    title: "javinfo: availability",
    description:
      "Media availability for a code: playback type (hls/magnet/sample/none), magnet count, HLS master + variants, subtitles, uncensored flag. For local playback use javinfo-open.",
    path: "/resolve/streams",
    queryFrom: "code",
    input: { code },
  },
];

/** Splits args into the filled path and the remaining query/body params. */
export function buildRequest(
  tool: Pick<EndpointTool, "path" | "queryFrom" | "queryRename">,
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
  if (tool.queryFrom) {
    const v = rest[tool.queryFrom];
    if (v === undefined || /^\.*$/.test(String(v)))
      throw new Error(`invalid ${tool.queryFrom}: ${JSON.stringify(v)}`);
    rest.q = v;
    delete rest[tool.queryFrom];
  }
  // Rename before the undefined sweep: an unset arg sets no target key, so the
  // API sees its own default rather than an empty value.
  for (const [from, to] of Object.entries(tool.queryRename ?? {})) {
    if (!(from in rest)) continue;
    const v = rest[from];
    delete rest[from];
    if (v !== undefined) rest[to] = v;
  }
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
