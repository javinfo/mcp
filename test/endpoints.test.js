import test from "node:test";
import assert from "node:assert/strict";

process.env.JAVINFO_MCP_NO_AUTOSTART = "1";
const { ENDPOINT_TOOLS, buildRequest } = await import("../dist/index.js");

test("buildRequest fills path params, encodes them, drops undefined", () => {
  const { path, rest } = buildRequest(
    { path: "/discover/studios/{name}" },
    { name: "S1 NO.1 STYLE", num: 5, page: undefined },
  );
  assert.equal(path, "/discover/studios/S1%20NO.1%20STYLE");
  assert.deepEqual(rest, { num: 5 });
});

test("endpoint tool names are unique and every {param} has an input", () => {
  const names = ENDPOINT_TOOLS.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
  for (const t of ENDPOINT_TOOLS)
    for (const [, p] of t.path.matchAll(/\{(\w+)\}/g)) assert.ok(p in t.input, `${t.name} missing ${p}`);
});

test("buildRequest rejects path params URL would normalize away", () => {
  for (const id of ["", ".", ".."]) assert.throws(() => buildRequest({ path: "/idols/{id}" }, { id }));
  assert.equal(buildRequest({ path: "/idols/{id}" }, { id: "a..b" }).path, "/idols/a..b");
});

test("capText leads with a truncation notice when over the cap", async () => {
  const { capText } = await import("../dist/index.js");
  assert.equal(capText({ a: 1 }), '{"a":1}');
  assert.match(capText({ s: "x".repeat(30_000) }), /^\[TRUNCATED: first 20000 of 30008 chars/);
});
