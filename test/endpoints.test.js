import test from "node:test";
import assert from "node:assert/strict";

process.env.JAVINFO_MCP_NO_AUTOSTART = "1";
process.env.JAVINFO_ARTIFACT_DIR = "/tmp/javinfo-test";
const { ENDPOINT_TOOLS, buildRequest, fitText } = await import("../dist/index.js");

test("buildRequest fills path params, encodes them, drops undefined", () => {
  const { path, rest } = buildRequest(
    { path: "/idols/{id}" },
    { id: "yua mikami", num: 5, page: undefined },
  );
  assert.equal(path, "/idols/yua%20mikami");
  assert.deepEqual(rest, { num: 5 });
});

test("buildRequest maps the queryFrom arg to q and drops the alias", () => {
  const { path, rest } = buildRequest(
    { path: "/analytics/idols/stats", queryFrom: "id" },
    { id: "yua-mikami", extra: 1 },
  );
  assert.equal(path, "/analytics/idols/stats");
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

test("javinfo-resolve writes the card to disk and returns path + markdown", async () => {
  const { readFileSync, existsSync, rmSync } = await import("node:fs");
  const resolve = ENDPOINT_TOOLS.find((t) => t.name === "javinfo-resolve");
  const png = Buffer.from("89504e470d0a1a0a", "hex"); // PNG magic
  const out = resolve.transform({
    input: "ssis1",
    code: "SSIS-001",
    link: "/movie?q=SSIS-001",
    card: { format: "png", mime: "image/png", dataUri: "data:image/png;base64," + png.toString("base64") },
  });
  assert.equal(out.card.format, "png");
  assert.match(out.card.markdown, /^!\[card\]\(\/tmp\/javinfo-test\/ssis-001\/card\.png\)$/);
  assert.equal(out.card.path, "/tmp/javinfo-test/ssis-001/card.png");
  assert.ok(existsSync(out.card.path));
  assert.deepEqual(readFileSync(out.card.path), png);
  assert.equal(out.link, "/movie?q=SSIS-001");
  rmSync("/tmp/javinfo-test", { recursive: true, force: true });
});

test("javinfo-resolve uses .jpeg for jpg and keeps svg inline markup", () => {
  const resolve = ENDPOINT_TOOLS.find((t) => t.name === "javinfo-resolve");
  const jpg = resolve.transform({
    code: "X-1",
    card: { format: "jpg", mime: "image/jpeg", dataUri: "data:image/jpeg;base64,AAAA" },
  });
  assert.match(jpg.card.path, /x-1\/card\.jpeg$/);
  const svg = resolve.transform({
    code: "X-2",
    card: { format: "svg", mime: "image/svg+xml", dataUri: "data:image/svg+xml," + encodeURIComponent("<svg/>") },
  });
  assert.match(svg.card.path, /x-2\/card\.svg$/);
});

test("javinfo-resolve survives a card it cannot write", () => {
  const resolve = ENDPOINT_TOOLS.find((t) => t.name === "javinfo-resolve");
  const out = resolve.transform({ code: "X-3", card: { format: "png" } }); // no dataUri
  assert.equal(out.code, "X-3");
  assert.match(out.card.error, /no data URI/);
});

test("javinfo-calendar transform samples code+title per day and keeps the full payload on disk", async () => {
  const { readFileSync } = await import("node:fs");
  const cal = ENDPOINT_TOOLS.find((t) => t.name === "javinfo-calendar");
  const releases = Array.from({ length: 458 }, (_, i) => ({ code: `X-${i}`, title: null, titleJa: `t${i}`, extra: "full record" }));
  const raw = { from: "2026-11-20", to: "2026-11-21", days: [{ date: "2026-11-20", count: 458, releases }] };
  const out = cal.transform(raw);
  assert.equal(out.days[0].releases.length, 20);
  assert.deepEqual(out.days[0].releases[0], { code: "X-0", title: "t0" });
  assert.equal(out.days[0].count, 458); // true total kept
  assert.match(out.note, /javinfo-movie/);
  // nothing lost: the full payload is on disk at `full`
  assert.match(out.full, /2026-11-20_2026-11-21\/calendar\.json$/);
  assert.deepEqual(JSON.parse(readFileSync(out.full, "utf8")), raw);
});

test("javinfo-idol-ohlc defaults bucket to month so a career fits the cap", () => {
  const ohlc = ENDPOINT_TOOLS.find((t) => t.name === "javinfo-idol-ohlc");
  const parsed = ohlc.input.bucket.parse(undefined);
  assert.equal(parsed, "month");
  assert.ok(ohlc.input.limit);
});

test("capText leads with a truncation notice when over the cap", async () => {
  const { capText } = await import("../dist/index.js");
  assert.equal(capText({ a: 1 }), '{"a":1}');
  assert.match(capText({ s: "x".repeat(30_000) }), /^\[TRUNCATED: first 20000 of 30008 chars/);
});

test("fitText passes small answers through untouched", () => {
  assert.equal(fitText("javinfo-trending", {}, { a: 1 }), '{"a":1}');
});

test("fitText spills an oversized answer to disk with a digest and a path", async () => {
  const { readFileSync, rmSync } = await import("node:fs");
  const big = {
    from: "2026-01-01",
    to: "2026-01-02",
    days: Array.from({ length: 300 }, (_, i) => ({ date: "2026-01-01", count: 300, releases: [{ code: `X-${i}`, title: "t".repeat(80) }] })),
  };
  const out = fitText("javinfo-calendar", { from: "2026-01-01", to: "2026-01-02" }, big);
  assert.match(out, /^\[FULL RESULT ON DISK: \d+ chars/);
  const path_ = out.match(/^path: (.+)$/m)[1];
  assert.equal(path_, "/tmp/javinfo-test/2026-01-01_2026-01-02/calendar.json");
  // nothing dropped: the file is the exact payload
  assert.deepEqual(JSON.parse(readFileSync(path_, "utf8")), big);
  // digest tells the model what it is missing
  const digestLine = JSON.parse(out.trim().split("\n").pop());
  assert.equal(digestLine.spilled.path, path_);
  assert.equal(digestLine.digest.shape.days, "array[300]");
  assert.equal(digestLine.digest.firstOfEachArray.days.shape.releases, "array[1]");
  rmSync("/tmp/javinfo-test", { recursive: true, force: true });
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
