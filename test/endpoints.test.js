import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.JAVINFO_MCP_NO_AUTOSTART = "1";
process.env.JAVINFO_ARTIFACT_DIR = "/tmp/javinfo-test";
const { ENDPOINT_TOOLS, buildRequest, fitText } = await import("../dist/index.js");

const MAX_TEXT = 20_000;

// Every test writes into its own throwaway artifacts dir; nothing is left behind.
const createdDirs = [];
const prevArtifactsDir = process.env.JAVINFO_ARTIFACT_DIR;

/** Fresh artifacts dir for one test, used for every write until the next call. */
function useArtifactsDir(prefix = "javinfo-endpoint-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdDirs.push(dir);
  process.env.JAVINFO_ARTIFACT_DIR = dir;
  return dir;
}

after(() => {
  process.env.JAVINFO_ARTIFACT_DIR = prevArtifactsDir;
  for (const dir of createdDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const tool = (name) => ENDPOINT_TOOLS.find((t) => t.name === name);
const pngDataUri = (bytes) => "data:image/png;base64," + Buffer.from(bytes).toString("base64");
/** Anything over the inline cap, so fitText spills it. */
const bigPayload = () => ({ s: "x".repeat(30_000) });
const spilledPath = (text) => text.match(/^path: (.+)$/m)[1];
const lastLine = (text) => JSON.parse(text.trim().split("\n").pop());

test("buildRequest fills path params, encodes them, drops undefined", () => {
  const { path: p, rest } = buildRequest({ path: "/idols/{id}" }, { id: "yua mikami", num: 5, page: undefined });
  assert.equal(p, "/idols/yua%20mikami");
  assert.deepEqual(rest, { num: 5 });
});

test("buildRequest maps the queryFrom arg to q and drops the alias", () => {
  const { path: p, rest } = buildRequest(
    { path: "/analytics/idols/stats", queryFrom: "id" },
    { id: "yua-mikami", extra: 1 },
  );
  assert.equal(p, "/analytics/idols/stats");
  assert.deepEqual(rest, { q: "yua-mikami", extra: 1 });
});

test("buildRequest rejects a missing or empty queryFrom arg", () => {
  assert.throws(() => buildRequest({ path: "/resolve", queryFrom: "code" }, { code: undefined }));
  for (const code of ["", ".", ".."]) assert.throws(() => buildRequest({ path: "/resolve", queryFrom: "code" }, { code }));
});

test("endpoint tool names are unique and every {param} has an input", () => {
  const names = ENDPOINT_TOOLS.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
  for (const t of ENDPOINT_TOOLS)
    for (const [, p] of t.path.matchAll(/\{(\w+)\}/g)) assert.ok(p in t.input, `${t.name} missing ${p}`);
});

test("queryFrom tools declare their arg and carry no path params", () => {
  for (const t of ENDPOINT_TOOLS) {
    if (!t.queryFrom) continue;
    assert.ok(t.queryFrom in t.input, `${t.name} queryFrom ${t.queryFrom} missing from input`);
    assert.doesNotMatch(t.path, /\{/, `${t.name} mixes queryFrom with a path param`);
  }
});

test("buildRequest rejects path params URL would normalize away", () => {
  for (const id of ["", ".", ".."]) assert.throws(() => buildRequest({ path: "/idols/{id}" }, { id }));
  assert.equal(buildRequest({ path: "/idols/{id}" }, { id: "a..b" }).path, "/idols/a..b");
});

// --- share cards ----------------------------------------------------------

test("javinfo-resolve writes the card to disk and returns path + markdown", () => {
  const dir = useArtifactsDir();
  const png = Buffer.from("89504e470d0a1a0a", "hex"); // PNG magic
  const out = tool("javinfo-resolve").transform({
    input: "ssis1",
    code: "SSIS-001",
    link: "/movie?q=SSIS-001",
    card: { format: "png", mime: "image/png", dataUri: pngDataUri(png) },
  });
  assert.equal(out.card.format, "png");
  const expected = path.join(dir, "ssis-001", "card.png");
  assert.equal(out.card.path, expected);
  assert.equal(out.card.markdown, `![card](${expected})`);
  assert.deepEqual(fs.readFileSync(out.card.path), png);
  assert.equal(out.link, "/movie?q=SSIS-001");
});

test("javinfo-resolve uses .jpeg for jpg and keeps svg inline markup", () => {
  useArtifactsDir();
  const jpg = tool("javinfo-resolve").transform({
    code: "X-1",
    card: { format: "jpg", mime: "image/jpeg", dataUri: "data:image/jpeg;base64,AAAA" },
  });
  assert.match(jpg.card.path, /x-1[\\/]card\.jpeg$/);
  const svg = tool("javinfo-resolve").transform({
    code: "X-2",
    card: { format: "svg", mime: "image/svg+xml", dataUri: "data:image/svg+xml," + encodeURIComponent("<svg/>") },
  });
  assert.match(svg.card.path, /x-2[\\/]card\.svg$/);
  assert.equal(fs.readFileSync(svg.card.path, "utf8"), "<svg/>");
});

test("javinfo-resolve refuses a card format that could pick the extension or path", () => {
  const dir = useArtifactsDir();
  const resolve = tool("javinfo-resolve");
  for (const format of [
    "x/../../../evil",
    "../../tmp/pwn",
    "gif",
    "png/../../x",
    "PNG ",
    "p n g",
    "constructor",
    "toString",
    "__proto__",
  ]) {
    const out = resolve.transform({
      code: "SSIS-001",
      card: { format, mime: "image/png", dataUri: pngDataUri("89504e470d0a1a0a") },
    });
    assert.match(out.card.error, /^unsupported card format: /, `format ${JSON.stringify(format)}`);
    assert.equal(out.card.path, undefined);
    assert.equal(out.card.markdown, undefined);
  }
  // nothing at all reached the disk
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("javinfo-resolve keeps every write inside the artifacts dir for hostile codes", () => {
  const dir = useArtifactsDir();
  const root = path.resolve(dir);
  const resolve = tool("javinfo-resolve");
  for (const code of ["..", ".", "", "../../etc", "../..", "a/../../b", "/abs/path", "..foo", "..."]) {
    const out = resolve.transform({ code, card: { format: "png", mime: "image/png", dataUri: pngDataUri("x") } });
    assert.ok(out.card.path, `code ${JSON.stringify(code)} did not write`);
    assert.ok(path.resolve(out.card.path).startsWith(root + path.sep), `${code} escaped: ${out.card.path}`);
    const slugDir = path.basename(path.dirname(out.card.path));
    assert.notEqual(slugDir, "..");
    assert.notEqual(slugDir, ".");
    assert.doesNotMatch(slugDir, /^\./);
    // the original code is reported back untouched
    if (code) assert.equal(out.code, code);
  }
  // "..", ".", "" and "..." all collapse to the fallback bucket
  for (const code of ["..", ".", "", "..."]) {
    const out = resolve.transform({ code, card: { format: "png", mime: "image/png", dataUri: pngDataUri("y") } });
    assert.equal(path.basename(path.dirname(out.card.path)), "card");
  }
  // empty code falls through to json.input instead of discarding it
  const fromInput = resolve.transform({
    code: "",
    input: "SSIS-001",
    card: { format: "png", mime: "image/png", dataUri: pngDataUri("z") },
  });
  assert.equal(path.basename(path.dirname(fromInput.card.path)), "ssis-001");
});

test("javinfo-resolve angle-brackets the markdown link when the path needs it", () => {
  const dir = useArtifactsDir("javinfo space(1)-");
  assert.match(dir, /[ ()]/);
  const out = tool("javinfo-resolve").transform({
    code: "SSIS-001",
    card: { format: "png", mime: "image/png", dataUri: pngDataUri("89504e470d0a1a0a") },
  });
  assert.equal(out.card.markdown, `![card](<${out.card.path}>)`);
  assert.ok(fs.existsSync(out.card.path));
  assert.deepEqual(out.card.markdown.match(/^!\[card\]\(<(.+)>\)$/).slice(1), [out.card.path]);
});

test("javinfo-resolve survives a card it cannot write", () => {
  useArtifactsDir();
  const out = tool("javinfo-resolve").transform({ code: "X-3", card: { format: "png" } }); // no dataUri
  assert.equal(out.code, "X-3");
  assert.match(out.card.error, /no data URI/);
});

// --- calendar compaction --------------------------------------------------

test("javinfo-calendar transform samples code+title per day and keeps the full payload on disk", () => {
  useArtifactsDir();
  const releases = Array.from({ length: 458 }, (_, i) => ({
    code: `X-${i}`,
    title: null,
    titleJa: `t${i}`,
    extra: "full record",
  }));
  const raw = { from: "2026-11-20", to: "2026-11-21", days: [{ date: "2026-11-20", count: 458, releases }] };
  const out = tool("javinfo-calendar").transform(raw);
  assert.equal(out.days[0].releases.length, 20); // small range keeps the full sample
  assert.deepEqual(out.days[0].releases[0], { code: "X-0", title: "t0" });
  assert.equal(out.days[0].count, 458); // true total kept
  assert.match(out.note, /javinfo-movie/);
  // nothing lost: the full payload is on disk at `full`, never at calendar.json
  assert.match(out.full, /2026-11-20_2026-11-21[\\/]calendar-full\.json$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(out.full, "utf8")), raw);
});

test("javinfo-calendar keeps a 30-day payload inline and never clobbers calendar-full.json", () => {
  const dir = useArtifactsDir();
  const days = Array.from({ length: 30 }, (_, d) => ({
    date: `2026-11-${String(d + 1).padStart(2, "0")}`,
    count: 240,
    releases: Array.from({ length: 240 }, (_, i) => ({
      code: `ABP-${100 + d}-${i}`,
      title: `タイトル${d}-${i}のとても長い作品名`.repeat(2),
      titleJa: `タイトル${d}-${i}`,
      extra: { sampleUrl: "https://example.test/" + "x".repeat(80), gallery: ["a", "b", "c"] },
    })),
  }));
  const raw = { from: "2026-11-01", to: "2026-11-30", days };
  const cli = tool("javinfo-calendar");
  const compact = cli.transform(raw);

  // structure survives, the sample is budgeted down instead of spilling again
  assert.equal(compact.days.length, 30);
  assert.equal(compact.days[0].count, 240);
  assert.equal(compact.days[29].date, "2026-11-30");
  assert.ok(compact.days[0].releases.length > 0);
  assert.ok(compact.days[0].releases.length <= 20);
  assert.match(compact.note, /javinfo-movie/);
  assert.match(compact.full, /2026-11-01_2026-11-30[\\/]calendar-full\.json$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(compact.full, "utf8")), raw);

  // the compacted view fits inline on its own, so fitText must not spill it…
  const inline = fitText("javinfo-calendar", { from: raw.from, to: raw.to }, compact);
  assert.ok(inline.length <= MAX_TEXT, `inline ${inline.length} chars`);
  assert.equal(inline, JSON.stringify(compact));
  // …and either way the untouched payload stays byte-identical
  assert.deepEqual(JSON.parse(fs.readFileSync(compact.full, "utf8")), raw);
  const slugDir = path.join(dir, "2026-11-01_2026-11-30");
  assert.equal(fs.existsSync(path.join(slugDir, "calendar.json")), false);
});

test("fitText cannot overwrite calendar-full.json even for a still-oversized calendar", () => {
  const dir = useArtifactsDir();
  // 400 days of fat records: compaction bottoms out at date+count, then this
  // hand-built object is deliberately too big for the inline cap.
  const raw = {
    from: "2025-01-01",
    to: "2026-02-04",
    days: Array.from({ length: 400 }, (_, d) => ({ date: `2025-01-${d}`, count: 3, releases: [{ code: `X-${d}` }] })),
  };
  const cli = tool("javinfo-calendar");
  const compact = cli.transform(raw);
  const huge = { ...compact, padding: "p".repeat(MAX_TEXT + 5_000) };
  const out = fitText("javinfo-calendar", { from: raw.from, to: raw.to }, huge);
  assert.match(out, /^\[FULL RESULT ON DISK: /);
  assert.deepEqual(JSON.parse(fs.readFileSync(compact.full, "utf8")), raw);
  assert.equal(spilledPath(out), path.join(dir, "2025-01-01_2026-02-04", "calendar.json"));
});

test("javinfo-idol-ohlc defaults bucket to month so a career fits the cap", () => {
  const ohlc = tool("javinfo-idol-ohlc");
  assert.equal(ohlc.input.bucket.parse(undefined), "month");
  assert.ok(ohlc.input.limit);
});

// --- slugFor (exercised through the artifact path it produces) -------------

test("slugFor never escapes the artifacts dir for missing or dot-only args", () => {
  const dir = useArtifactsDir();
  const root = path.resolve(dir);
  for (const args of [{ q: ".." }, { seed: "" }, { id: ".." }, { q: "   " }, { q: "." }, { name: "..." }]) {
    const file = spilledPath(fitText("javinfo-trending", args, bigPayload()));
    assert.ok(path.resolve(file).startsWith(root + path.sep), `${JSON.stringify(args)} → ${file}`);
    assert.equal(path.basename(path.dirname(file)), "latest");
  }
});

test("slugFor keeps compare, resolve-batch and paginated spills apart", () => {
  const dir = useArtifactsDir();
  const cases = [
    [{ a: "SSIS-001", b: "Yua Mikami" }, "ssis-001_vs_yua_mikami"],
    [{ a: "SSIS-001", b: undefined }, "ssis-001_vs_b"],
    [{ codes: ["SSIS-001", "ABP-002"] }, "batch_2_ssis-001"],
    [{ codes: [] }, "batch_0_empty"],
    [{ id: "yua-mikami", page: 2 }, "yua-mikami_p2"],
    [{ id: "yua-mikami", page: 1 }, "yua-mikami"],
    [{ id: "yua-mikami", page: 2.9 }, "yua-mikami_p2"],
    [{ q: "A".repeat(400) }, "a".repeat(120)],
    [{ code: "SSIS-001", page: 3 }, "ssis-001_p3"],
  ];
  for (const [args, slug] of cases) {
    const file = spilledPath(fitText("javinfo-trending", args, bigPayload()));
    assert.equal(path.basename(path.dirname(file)), slug, JSON.stringify(args));
    assert.ok(path.resolve(file).startsWith(path.resolve(dir) + path.sep));
  }
  // distinct subjects must not share one file
  const a = spilledPath(fitText("javinfo-trending", { id: "x", page: 2 }, bigPayload()));
  const b = spilledPath(fitText("javinfo-trending", { id: "x", page: 1 }, bigPayload()));
  assert.notEqual(a, b);
});

// --- fitText / digest bounds ---------------------------------------------

test("capText leads with a truncation notice when over the cap", async () => {
  const { capText } = await import("../dist/index.js");
  assert.equal(capText({ a: 1 }), '{"a":1}');
  assert.match(capText({ s: "x".repeat(30_000) }), /^\[TRUNCATED: first 20000 of 30008 chars/);
});

test("artifact dirs and files are created private (0700 / 0600)", () => {
  const dir = useArtifactsDir();
  const file = spilledPath(fitText("javinfo-trending", { q: "perms" }, bigPayload()));
  const mode = (p) => fs.statSync(p).mode & 0o777;
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(path.dirname(file)), 0o700);
  assert.equal(mode(file), 0o600);
});

test("fitText passes small answers through untouched", () => {
  assert.equal(fitText("javinfo-trending", {}, { a: 1 }), '{"a":1}');
});

test("fitText spills an oversized answer to disk with a digest and a path", () => {
  const dir = useArtifactsDir();
  const big = {
    from: "2026-01-01",
    to: "2026-01-02",
    days: Array.from({ length: 300 }, (_, i) => ({
      date: "2026-01-01",
      count: 300,
      releases: [{ code: `X-${i}`, title: "t".repeat(80) }],
    })),
  };
  const out = fitText("javinfo-calendar", { from: "2026-01-01", to: "2026-01-02" }, big);
  assert.match(out, /^\[FULL RESULT ON DISK: \d+ chars/);
  const file = spilledPath(out);
  assert.equal(file, path.join(dir, "2026-01-01_2026-01-02", "calendar.json"));
  // nothing dropped: the file is the exact payload
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), big);
  // digest tells the model what it is missing
  const payload = lastLine(out);
  assert.equal(payload.spilled.path, file);
  assert.equal(payload.digest.shape.days, "array[300]");
  assert.equal(payload.digest.firstOfEachArray.days.shape.releases, "array[1]");
});

test("fitText reports true UTF-8 bytes and stays inside the cap for a wide multibyte payload", () => {
  const dir = useArtifactsDir();
  const wide = {};
  for (let i = 0; i < 200; i++) {
    wide[`key${i}`] = {
      title: `日本語のタイトル${i}`.repeat(20),
      nested: { deeper: { deepest: `深い${i}`.repeat(50) }, list: [{ a: i }] },
    };
  }
  const raw = JSON.stringify(wide);
  assert.ok(raw.length > MAX_TEXT);
  const out = fitText("javinfo-trending", { q: "wide" }, wide);
  assert.ok(out.length <= MAX_TEXT, `output ${out.length} chars`);
  const payload = lastLine(out);
  assert.ok(payload.spilled.path.startsWith(path.resolve(dir) + path.sep));
  assert.equal(payload.spilled.bytes, Buffer.byteLength(raw, "utf8"));
  assert.equal(payload.spilled.chars, raw.length);
  // multibyte text: bytes must exceed chars, and match the file on disk
  assert.ok(payload.spilled.bytes > payload.spilled.chars);
  const onDisk = fs.readFileSync(payload.spilled.path);
  assert.equal(onDisk.length, payload.spilled.bytes);
  assert.equal(onDisk.toString("utf8"), raw);
  // the digest is bounded: 30 keys shown, the rest counted
  assert.equal(payload.digest.keys.length, 30);
  assert.equal(payload.digest._omittedKeys, 170);
});

test("fitText bounds a deeply nested payload too (digest depth cap)", () => {
  useArtifactsDir();
  const build = (depth) =>
    depth === 0
      ? { leaf: "日本語".repeat(50), a: [1, 2, 3], b: { c: { d: { e: "x".repeat(200) } } } }
      : { [`level${depth}`]: build(depth - 1), [`array${depth}`]: [build(depth - 1)], filler: "y".repeat(300) };
  const deep = build(8);
  const out = fitText("javinfo-trending", { q: "deep" }, deep);
  assert.ok(out.length <= MAX_TEXT, `output ${out.length} chars`);
  const payload = lastLine(out);
  assert.equal(payload.spilled.bytes, Buffer.byteLength(JSON.stringify(deep), "utf8"));
});

test("fitText still fits the cap when even a bounded digest is too large", () => {
  useArtifactsDir();
  // 30 arrays whose first element is a 30-key object of long strings: bounded per
  // level, still ~150k chars once nested — the digest must be dropped, not sent.
  const fat = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, "値".repeat(80)]));
  const huge = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`arr${i}`, [fat]]));
  const out = fitText("javinfo-trending", { q: "huge" }, huge);
  assert.ok(out.length <= MAX_TEXT, `output ${out.length} chars`);
  const payload = lastLine(out);
  assert.ok(payload.spilled.path);
  assert.equal(payload.spilled.bytes, Buffer.byteLength(JSON.stringify(huge), "utf8"));
  assert.deepEqual(Object.keys(payload), ["spilled"]); // fell back to the bare location
});

// --- read hints ----------------------------------------------------------

test("fitText derives the read hint from the payload's top-level shape", () => {
  const dir = useArtifactsDir();
  const file = (out) => spilledPath(out);

  const arr = fitText("javinfo-trending", { q: "arr" }, Array.from({ length: 2_000 }, (_, i) => ({ i, t: "z" })));
  assert.match(arr, new RegExp(`jq '\\.\\[0\\]' '${file(arr).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'`));

  const obj = fitText("javinfo-calendar", { from: "a", to: "b" }, { days: [{ d: 1 }], s: "x".repeat(30_000) });
  assert.match(obj, /jq '\.days\[0\]' '.*calendar\.json'/);

  const flat = fitText("javinfo-trending", { q: "flat" }, { s: "x".repeat(30_000) });
  assert.match(flat, /jq 'keys' '.*trending\.json'/);
  assert.ok(flat.includes(path.join(dir, "flat")));
});

test("fitText shell-quotes a path with spaces in the hint", () => {
  useArtifactsDir("javinfo hint space-");
  const out = fitText("javinfo-trending", { q: "spaced" }, { days: [{ d: 1 }], s: "x".repeat(30_000) });
  assert.match(out, /jq '\.days\[0\]' '\/.*javinfo hint space-.*'/);
});

test("fitText falls back to truncation when the file cannot be written", () => {
  const prev = process.env.JAVINFO_ARTIFACT_DIR;
  process.env.JAVINFO_ARTIFACT_DIR = "/proc/nope/javinfo"; // unwritable
  try {
    const out = fitText("javinfo-idol-ohlc", { id: "x" }, { s: "y".repeat(30_000) });
    assert.match(out, /^\[TRUNCATED: first 20000/);
  } finally {
    process.env.JAVINFO_ARTIFACT_DIR = prev;
  }
});
