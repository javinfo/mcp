import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.JAVINFO_MCP_NO_AUTOSTART = "1";
const { pruneArtifacts } = await import("../dist/index.js");

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);

function root() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "javinfo-prune-"));
}

/** Write <root>/<slug>/<name> with an mtime `ageHours` before NOW. */
function artifact(base, slug, name, ageHours) {
  const dir = path.join(base, slug);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, "x");
  const t = new Date(NOW - ageHours * HOUR);
  fs.utimesSync(file, t, t);
  return file;
}

test("prune drops artifacts older than the TTL and keeps fresh ones", () => {
  const base = root();
  const old = artifact(base, "ssis-001", "card.png", 30);
  const fresh = artifact(base, "yua-mikami", "idol-ohlc.json", 2);
  const out = pruneArtifacts({ root: base, ttlHours: 24, maxFiles: 0, now: NOW });
  assert.deepEqual(out, { removed: 1, kept: 1 });
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(fresh), true);
  // the emptied directory goes too, the occupied one stays
  assert.equal(fs.existsSync(path.join(base, "ssis-001")), false);
  assert.equal(fs.existsSync(path.join(base, "yua-mikami")), true);
  fs.rmSync(base, { recursive: true, force: true });
});

test("prune caps the file count, evicting oldest first", () => {
  const base = root();
  const files = [10, 8, 6, 4, 2].map((h, i) => artifact(base, `slug-${i}`, "card.png", h));
  const out = pruneArtifacts({ root: base, ttlHours: 0, maxFiles: 2, now: NOW });
  assert.deepEqual(out, { removed: 3, kept: 2 });
  // the two most recent survive (2h and 4h old)
  assert.equal(fs.existsSync(files[4]), true);
  assert.equal(fs.existsSync(files[3]), true);
  for (const f of files.slice(0, 3)) assert.equal(fs.existsSync(f), false);
  fs.rmSync(base, { recursive: true, force: true });
});

test("prune leaves foreign files, extensions and nested dirs alone", () => {
  const base = root();
  const notes = artifact(base, "slug", "notes.txt", 99); // unknown extension
  const nested = path.join(base, "slug", "deeper", "card.png");
  fs.mkdirSync(path.dirname(nested), { recursive: true });
  fs.writeFileSync(nested, "x");
  fs.utimesSync(nested, new Date(NOW - 99 * HOUR), new Date(NOW - 99 * HOUR));
  const topLevel = path.join(base, "stray.json");
  fs.writeFileSync(topLevel, "x");
  fs.utimesSync(topLevel, new Date(NOW - 99 * HOUR), new Date(NOW - 99 * HOUR));

  const out = pruneArtifacts({ root: base, ttlHours: 1, maxFiles: 0, now: NOW });
  assert.equal(out.removed, 0);
  for (const f of [notes, nested, topLevel]) assert.equal(fs.existsSync(f), true, f);
  fs.rmSync(base, { recursive: true, force: true });
});

test("prune with 0 disables each rule", () => {
  const base = root();
  for (let i = 0; i < 4; i++) artifact(base, `s-${i}`, "card.png", 500);
  assert.deepEqual(pruneArtifacts({ root: base, ttlHours: 0, maxFiles: 0, now: NOW }), { removed: 0, kept: 4 });
  fs.rmSync(base, { recursive: true, force: true });
});

test("prune on a missing directory is a no-op", () => {
  assert.deepEqual(pruneArtifacts({ root: path.join(os.tmpdir(), "javinfo-does-not-exist-xyz"), now: NOW }), {
    removed: 0,
    kept: 0,
  });
});

test("prune with both knobs passed never reads the host config.toml", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "javinfo-prune-host-"));
  const cfgDir = path.join(home, "javinfo");
  fs.mkdirSync(cfgDir, { recursive: true });
  // Host policy would keep a single file if it were consulted.
  fs.writeFileSync(path.join(cfgDir, "config.toml"), "artifacts_ttl_hours = 1\nartifacts_max_files = 1\n");

  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = home;
  try {
    const base = root();
    for (let i = 0; i < 5; i++) artifact(base, `slug-${i}`, "card.png", i);
    // Explicit knobs win outright: 3 survivors, not the host's 1.
    assert.deepEqual(pruneArtifacts({ root: base, ttlHours: 0, maxFiles: 3, now: NOW }), { removed: 2, kept: 3 });
    fs.rmSync(base, { recursive: true, force: true });

    // One knob left undefined → the host value is used for that one only.
    const base2 = root();
    for (let i = 0; i < 5; i++) artifact(base2, `slug-${i}`, "card.png", i);
    assert.deepEqual(pruneArtifacts({ root: base2, ttlHours: 0, now: NOW }), { removed: 4, kept: 1 });
    fs.rmSync(base2, { recursive: true, force: true });
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("prune defaults come from config.toml (artifacts_ttl_hours / artifacts_max_files)", async () => {
  const { resolveArtifactPrune } = await import("../dist/index.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "javinfo-prune-cfg-"));
  const dir = path.join(home, ".config", "javinfo");
  fs.mkdirSync(dir, { recursive: true });

  // defaults when nothing is configured
  assert.deepEqual(resolveArtifactPrune({}, home), { ttlHours: 24, maxFiles: 200 });

  // bare TOML integers are picked up
  fs.writeFileSync(path.join(dir, "config.toml"), "artifacts_ttl_hours = 6\nartifacts_max_files = 20\n");
  assert.deepEqual(resolveArtifactPrune({}, home), { ttlHours: 6, maxFiles: 20 });

  // 0 is respected as "disabled", not treated as unset
  fs.writeFileSync(path.join(dir, "config.toml"), "artifacts_ttl_hours = 0\nartifacts_max_files = 0\n");
  assert.deepEqual(resolveArtifactPrune({}, home), { ttlHours: 0, maxFiles: 0 });
  fs.rmSync(home, { recursive: true, force: true });
});
