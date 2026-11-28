import test from "node:test";
import assert from "node:assert/strict";

process.env.JAVINFO_MCP_NO_AUTOSTART = "1";
process.env.JAVINFO_ARTIFACT_DIR = "/tmp/javinfo-test";
const { ENDPOINT_TOOLS, buildRequest } = await import("../dist/index.js");

const tool = (name) => ENDPOINT_TOOLS.find((t) => t.name === name);

// The core API mirrors these in zod; a drift here is a silently stripped param
// (the API ignores unknown query keys rather than rejecting them), so pin them.

test("buildRequest renames a query arg to the API param name", () => {
  const { path, rest } = buildRequest(
    { path: "/analytics/leaderboard", queryRename: { windowDays: "range" } },
    { windowDays: 7, num: 5 },
  );
  assert.equal(path, "/analytics/leaderboard");
  assert.deepEqual(rest, { range: 7, num: 5 });
  assert.ok(!("windowDays" in rest));
});

test("buildRequest omits the renamed target when the arg is undefined", () => {
  const { rest } = buildRequest(
    { path: "/discover/tags", queryRename: { windowDays: "range" } },
    { windowDays: undefined, num: 30 },
  );
  // Neither the MCP name nor the API name is sent — the API default applies.
  assert.deepEqual(rest, { num: 30 });
});

test("buildRequest keeps a falsey-but-set renamed value", () => {
  const { rest } = buildRequest({ path: "/x", queryRename: { a: "range" } }, { a: 0, b: "" });
  assert.deepEqual(rest, { range: 0, b: "" });
});

test("buildRequest composes queryFrom and queryRename", () => {
  const { path, rest } = buildRequest(
    { path: "/x", queryFrom: "code", queryRename: { windowDays: "range" } },
    { code: "SSIS-001", windowDays: 90 },
  );
  assert.equal(path, "/x");
  assert.deepEqual(rest, { q: "SSIS-001", range: 90 });
});

test("buildRequest is a no-op without queryRename", () => {
  const { rest } = buildRequest({ path: "/discover/underrated" }, { minAgeDays: 30, num: 5 });
  assert.deepEqual(rest, { minAgeDays: 30, num: 5 });
});

test("windowDays tools send `range` and never `windowDays`", () => {
  const expected = {
    "javinfo-leaderboard": { path: "/analytics/leaderboard", min: 7, max: 365 },
    "javinfo-trending": { path: "/discover/trending", min: 1, max: 365 },
    "javinfo-tags": { path: "/discover/tags", min: 1, max: 365 },
    "javinfo-studios": { path: "/discover/studios", min: 30, max: 3650 },
  };
  for (const [name, want] of Object.entries(expected)) {
    const t = tool(name);
    assert.ok(t, `${name} missing`);
    assert.equal(t.path, want.path, `${name} path`);
    assert.deepEqual(t.queryRename, { windowDays: "range" }, `${name} rename`);
    // The API param is not also declared — one spelling only.
    assert.ok(!("range" in t.input), `${name} must not declare range in its own input`);

    const { rest } = buildRequest(t, { windowDays: 7, num: 1 });
    assert.equal(rest.range, 7, `${name} sends range`);
    assert.ok(!("windowDays" in rest), `${name} must not send windowDays`);

    const { rest: unset } = buildRequest(t, { num: 1 });
    assert.ok(!("range" in unset) && !("windowDays" in unset), `${name} default left to the API`);
  }
});

test("windowDays bounds match the core API", () => {
  // core: leaderboard range 7-365, trending/tags 1-365, studios 30-3650.
  const bounds = { "javinfo-leaderboard": [7, 365], "javinfo-trending": [1, 365], "javinfo-tags": [1, 365], "javinfo-studios": [30, 3650] };
  for (const [name, [min, max]] of Object.entries(bounds)) {
    const schema = tool(name).input.windowDays;
    assert.equal(schema.safeParse(min).success, true, `${name} accepts ${min}`);
    assert.equal(schema.safeParse(max).success, true, `${name} accepts ${max}`);
    assert.equal(schema.safeParse(min - 1).success, false, `${name} rejects ${min - 1}`);
    assert.equal(schema.safeParse(max + 1).success, false, `${name} rejects ${max + 1}`);
  }
});

test("every queryRename source is a declared arg and nothing collides", () => {
  for (const t of ENDPOINT_TOOLS) {
    if (!t.queryRename) continue;
    const pathParams = [...t.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
    for (const [from, to] of Object.entries(t.queryRename)) {
      assert.ok(from in t.input, `${t.name}: rename source ${from} missing from input`);
      assert.equal(typeof to, "string", `${t.name}: rename target for ${from} must be a string`);
      assert.notEqual(from, to, `${t.name}: ${from} renames to itself`);
      assert.ok(!pathParams.includes(from), `${t.name}: ${from} is also a path param`);
      assert.notEqual(t.queryFrom, from, `${t.name}: ${from} is also the queryFrom arg`);
      // A target that is also an MCP arg would be silently overwritten.
      assert.ok(!(to in t.input), `${t.name}: rename target ${to} is also an input arg`);
    }
  }
});

test("javinfo-idols num caps at the API's 50 and keeps its page", () => {
  const idols = tool("javinfo-idols");
  assert.equal(idols.input.num.safeParse(50).success, true);
  assert.equal(idols.input.num.safeParse(51).success, false); // core transforms to min(n, 50)
  assert.equal(idols.input.page.safeParse(2).success, true);
  assert.equal(idols.input.num.safeParse(undefined).success, true);
  assert.deepEqual(buildRequest(idols, { q: "yua", num: 20, page: 3 }).rest, { q: "yua", num: 20, page: 3 });
});

test("javinfo-studio caps num at the catalogue's 50, not the directory's 100", () => {
  // core: /studios with `q` clamps to min(num ?? 20, 50); the studio directory
  // tool is separately bounded at 100.
  const studio = tool("javinfo-studio");
  assert.equal(studio.input.num.safeParse(50).success, true);
  assert.equal(studio.input.num.safeParse(51).success, false);
  assert.equal(tool("javinfo-studios").input.num.safeParse(100).success, true);
});

test("javinfo-pick exposes the API's censored filter", () => {
  const pick = tool("javinfo-pick");
  const { censored } = pick.input;
  assert.equal(censored.safeParse("censored").success, true);
  assert.equal(censored.safeParse("uncensored").success, true);
  assert.equal(censored.safeParse(undefined).success, true);
  // The index choice belongs to the API; the tool only names the pool.
  assert.equal(censored.safeParse("javbus").success, false);
  assert.deepEqual(buildRequest(pick, { censored: "uncensored", num: 5 }).rest, {
    censored: "uncensored",
    num: 5,
  });
});

test("javinfo-calendar requires ISO dates so a slashed date fails locally", () => {
  const cal = tool("javinfo-calendar");
  assert.equal(cal.input.from.safeParse("2026-01-01").success, true);
  assert.equal(cal.input.from.safeParse("2026/01/01").success, false); // core z.iso.date()
  assert.equal(cal.input.to.safeParse(undefined).success, true);
  assert.deepEqual(buildRequest(cal, { from: "2026-01-01", to: "2026-01-31" }).rest, {
    from: "2026-01-01",
    to: "2026-01-31",
  });
});

test("javinfo-suggest targets the mounted /discover/suggest route", () => {
  // core defines `/suggestion` plus a `/suggest` alias; the alias is the one the
  // app mounts and the one kept for this package.
  assert.equal(tool("javinfo-suggest").path, "/discover/suggest");
});

test("route and method for every tool match the core mounts", () => {
  // Analytics and resolve ride bare sub-paths under their prefixes; only the
  // resolve root is a prefix with no sub-path.
  const routes = {
    "javinfo-idols": ["/idols", undefined],
    "javinfo-idol": ["/idols/{id}", undefined],
    "javinfo-idol-stats": ["/analytics/idols/stats", undefined],
    "javinfo-idol-timeline": ["/analytics/idols/timeline", undefined],
    "javinfo-idol-costars": ["/analytics/idols/costars", undefined],
    "javinfo-idol-ohlc": ["/analytics/idols/ohlc", undefined],
    "javinfo-leaderboard": ["/analytics/leaderboard", undefined],
    "javinfo-market": ["/analytics/market", undefined],
    "javinfo-trending": ["/discover/trending", undefined],
    "javinfo-underrated": ["/discover/underrated", undefined],
    "javinfo-similar": ["/discover/similar", undefined],
    "javinfo-suggest": ["/discover/suggest", undefined],
    "javinfo-duel": ["/discover/duel", undefined],
    "javinfo-calendar": ["/discover/calendar", undefined],
    "javinfo-genres": ["/discover/genres", undefined],
    "javinfo-tags": ["/discover/tags", undefined],
    "javinfo-studios": ["/discover/studios", undefined],
    "javinfo-studio": ["/discover/studios", undefined],
    "javinfo-series": ["/discover/series", undefined],
    "javinfo-pick": ["/discover/random", undefined],
    "javinfo-for-you": ["/discover/for-you", undefined],
    "javinfo-catalogue-stats": ["/discover/stats", undefined],
    "javinfo-resolve": ["/resolve", undefined],
    "javinfo-resolve-batch": ["/resolve/batch", "POST"],
    "javinfo-compare": ["/resolve/compare", undefined],
    "javinfo-provenance": ["/resolve/provenance", undefined],
    "javinfo-streams": ["/resolve/streams", undefined],
  };
  assert.equal(ENDPOINT_TOOLS.length, Object.keys(routes).length, "all 27 tools covered");
  for (const [name, [path, method]] of Object.entries(routes)) {
    const t = tool(name);
    assert.ok(t, `${name} missing`);
    assert.equal(t.path, path, `${name} path`);
    assert.equal(t.method ?? "GET", method ?? "GET", `${name} method`);
  }
  // Batch is the only writer.
  assert.deepEqual(ENDPOINT_TOOLS.filter((t) => t.method === "POST").map((t) => t.name), ["javinfo-resolve-batch"]);
});

test("numeric arg bounds match the core schemas", () => {
  const cases = [
    ["javinfo-idol-costars", "num", 1, 50],
    ["javinfo-market", "weeks", 2, 52],
    ["javinfo-market", "movers", 1, 50],
    ["javinfo-underrated", "minAgeDays", 30, 3650],
    ["javinfo-genres", "num", 1, 200],
    ["javinfo-tags", "num", 1, 100],
    ["javinfo-studios", "num", 1, 100],
    ["javinfo-series", "num", 1, 50],
    ["javinfo-pick", "num", 1, 50],
    ["javinfo-for-you", "num", 1, 50],
    ["javinfo-for-you", "lookback", 1, 100],
    ["javinfo-suggest", "num", 1, 20],
    ["javinfo-similar", "num", 1, 50],
    ["javinfo-trending", "num", 1, 50],
    ["javinfo-leaderboard", "num", 1, 100],
    ["javinfo-idol-ohlc", "limit", 10, 2000],
  ];
  for (const [name, key, min, max] of cases) {
    const schema = tool(name).input[key];
    assert.ok(schema, `${name}.${key} missing`);
    assert.equal(schema.safeParse(min).success, true, `${name}.${key} accepts ${min}`);
    assert.equal(schema.safeParse(max).success, true, `${name}.${key} accepts ${max}`);
    assert.equal(schema.safeParse(min - 1).success, false, `${name}.${key} rejects ${min - 1}`);
    assert.equal(schema.safeParse(max + 1).success, false, `${name}.${key} rejects ${max + 1}`);
  }
});

test("javinfo-resolve-batch caps the code list at the API's 100", () => {
  const codes = tool("javinfo-resolve-batch").input.codes;
  assert.equal(codes.safeParse(["SSIS-001"]).success, true);
  assert.equal(codes.safeParse([]).success, false);
  assert.equal(codes.safeParse(Array.from({ length: 100 }, (_, i) => `X-${i}`)).success, true);
  assert.equal(codes.safeParse(Array.from({ length: 101 }, (_, i) => `X-${i}`)).success, false);
});

test("enum args accept exactly the API's values", () => {
  const enums = {
    "javinfo-leaderboard": { metric: ["releases", "rating", "momentum"] },
    "javinfo-idol-ohlc": { bucket: ["day", "week", "month"] },
    "javinfo-resolve": { format: ["png", "jpg", "svg"] },
    "javinfo-pick": { censored: ["censored", "uncensored"] },
  };
  for (const [name, fields] of Object.entries(enums)) {
    for (const [field, values] of Object.entries(fields)) {
      const schema = tool(name).input[field];
      for (const v of values) assert.equal(schema.safeParse(v).success, true, `${name}.${field} accepts ${v}`);
      assert.equal(schema.safeParse("bogus").success, false, `${name}.${field} rejects a non-value`);
    }
  }
});
