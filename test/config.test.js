import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.JAVINFO_MCP_NO_AUTOSTART = "1";
const {
  configDir,
  configPath,
  parseTopLevelStrings,
  loadConfig,
  resolveApiKey,
  resolveBaseUrl,
  seedApiKeyFromEnv,
  mergeApiKeyIntoToml,
  resolveArtifactsDir,
  DEFAULT_BASE_URL,
} = await import("../dist/index.js");

// Every temp home made by a test is registered here and removed once the file is
// done, so no test (or assertion) can leak a directory.
const homes = [];
after(() => {
  for (const home of homes) fs.rmSync(home, { recursive: true, force: true });
});

function tempHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "javinfo-mcp-cfg-"));
  homes.push(home);
  return home;
}

/** Write ~/.config/javinfo/config.toml under `home` and return `home`. */
function homeWithConfig(raw) {
  const home = tempHome();
  const dir = path.join(home, ".config", "javinfo");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.toml"), raw);
  return home;
}

/** Default artifacts dir: <tmpdir>/javinfo-<uid> on POSIX, else <tmpdir>/javinfo. */
const expectedDefaultDir =
  typeof process.getuid === "function"
    ? path.join(os.tmpdir(), `javinfo-${process.getuid()}`)
    : path.join(os.tmpdir(), "javinfo");

test("configDir uses XDG_CONFIG_HOME when set", () => {
  const home = "/home/u";
  assert.equal(configDir({ XDG_CONFIG_HOME: "/xdg" }, home), path.join("/xdg", "javinfo"));
  assert.equal(configDir({}, home), path.join(home, ".config", "javinfo"));
});

test("parseTopLevelStrings reads api_key and base_url before tables", () => {
  const raw = `
# comment
api_key = "jvi_test"
base_url = "https://example.test/"

[players]
vlc = "/usr/bin/vlc"
api_key = "ignored_in_table"
`;
  const cfg = parseTopLevelStrings(raw);
  assert.equal(cfg.apiKey, "jvi_test");
  assert.equal(cfg.baseUrl, "https://example.test/");
});

test("resolveApiKey: env wins over file", () => {
  const home = homeWithConfig('api_key = "jvi_file"\n');
  assert.equal(resolveApiKey({ JAVINFO_API_KEY: "jvi_env" }, home), "jvi_env");
  assert.equal(resolveApiKey({}, home), "jvi_file");
  assert.equal(resolveApiKey({}, tempHome()), null);
});

test("resolveBaseUrl: env, then file, then default", () => {
  const home = homeWithConfig('base_url = "https://from.file"\n');
  assert.equal(
    resolveBaseUrl({ JAVINFO_BASE_URL: "https://from.env/" }, home),
    "https://from.env",
  );
  assert.equal(resolveBaseUrl({}, home), "https://from.file");
  assert.equal(resolveBaseUrl({}, tempHome()), DEFAULT_BASE_URL);
});

test("mergeApiKeyIntoToml preserves [players] and empty file", () => {
  assert.equal(mergeApiKeyIntoToml("", "jvi_x"), 'api_key = "jvi_x"\n');
  const withPlayers = '[players]\nvlc = "/usr/bin/vlc"\n';
  const merged = mergeApiKeyIntoToml(withPlayers, "jvi_x");
  assert.match(merged, /^api_key = "jvi_x"/m);
  assert.match(merged, /\[players\]/);
  assert.match(merged, /vlc = "\/usr\/bin\/vlc"/);

  const emptyKey = 'api_key = ""\n[players]\nmpv = "/usr/bin/mpv"\n';
  const replaced = mergeApiKeyIntoToml(emptyKey, "jvi_y");
  assert.match(replaced, /api_key = "jvi_y"/);
  assert.doesNotMatch(replaced, /api_key = ""/);
  assert.match(replaced, /\[players\]/);
});

test("seedApiKeyFromEnv writes only when file key empty", () => {
  const home = tempHome();
  const file = configPath({}, home);

  // no env → no write
  assert.equal(seedApiKeyFromEnv({}, home), false);
  assert.equal(fs.existsSync(file), false);

  // env + missing file → write
  assert.equal(seedApiKeyFromEnv({ JAVINFO_API_KEY: "jvi_seed" }, home), true);
  assert.equal(loadConfig({}, home).apiKey, "jvi_seed");

  // existing non-empty key → no overwrite
  assert.equal(seedApiKeyFromEnv({ JAVINFO_API_KEY: "jvi_other" }, home), false);
  assert.equal(loadConfig({}, home).apiKey, "jvi_seed");

  // empty key in file + env → write
  const home2 = homeWithConfig('api_key = ""\n[players]\nvlc = "/bin/vlc"\n');
  const dir2 = configDir({}, home2);
  assert.equal(seedApiKeyFromEnv({ JAVINFO_API_KEY: "jvi_fill" }, home2), true);
  const raw = fs.readFileSync(path.join(dir2, "config.toml"), "utf8");
  assert.match(raw, /api_key = "jvi_fill"/);
  assert.match(raw, /\[players\]/);
  assert.match(raw, /vlc = "\/bin\/vlc"/);
});

test("artifacts dir: env wins over config.toml, config wins over the default", () => {
  const home = homeWithConfig('artifacts_dir = "/srv/javinfo-artifacts"\n');

  // config.toml key is used when no env override
  assert.equal(resolveArtifactsDir({}, home), "/srv/javinfo-artifacts");
  // env wins over the file
  assert.equal(resolveArtifactsDir({ JAVINFO_ARTIFACT_DIR: "/tmp/env-art" }, home), "/tmp/env-art");
  // legacy env name still honored (one release of grace) but loses to the new one
  assert.equal(resolveArtifactsDir({ JAVINFO_CARD_DIR: "/tmp/legacy" }, home), "/tmp/legacy");
  assert.equal(
    resolveArtifactsDir({ JAVINFO_ARTIFACT_DIR: "/tmp/new", JAVINFO_CARD_DIR: "/tmp/legacy" }, home),
    "/tmp/new",
  );
  // nothing configured anywhere -> per-user tmpdir default
  assert.equal(resolveArtifactsDir({}, tempHome()), expectedDefaultDir);
});

test("default artifacts dir is per-user, not a shared <tmpdir>/javinfo", () => {
  const dir = resolveArtifactsDir({}, tempHome());
  assert.equal(dir, expectedDefaultDir);
  if (typeof process.getuid === "function") {
    assert.equal(dir, path.join(os.tmpdir(), `javinfo-${process.getuid()}`));
    assert.notEqual(dir, path.join(os.tmpdir(), "javinfo"));
  }
});

test("artifacts_dir beats card_dir in config.toml regardless of line order", () => {
  // canonical key first, legacy alias after — the alias must not win
  assert.equal(
    parseTopLevelStrings('artifacts_dir = "/srv/a"\ncard_dir = "/srv/b"\n').artifactsDir,
    "/srv/a",
  );
  // alias first, canonical key after — same answer
  assert.equal(
    parseTopLevelStrings('card_dir = "/srv/b"\nartifacts_dir = "/srv/a"\n').artifactsDir,
    "/srv/a",
  );
  // alias alone still works (one release of grace)
  assert.equal(parseTopLevelStrings('card_dir = "/srv/b"').artifactsDir, "/srv/b");

  // and the same rule holds end-to-end through the config file
  const home = homeWithConfig('artifacts_dir = "/srv/a"\ncard_dir = "/srv/b"\n');
  assert.equal(resolveArtifactsDir({}, home), "/srv/a");
  assert.equal(resolveArtifactsDir({ JAVINFO_ARTIFACT_DIR: "/srv/env" }, home), "/srv/env");
});

test("artifacts dir expands a leading ~/ from env and config.toml", () => {
  const home = tempHome();

  // env (both names)
  assert.equal(
    resolveArtifactsDir({ JAVINFO_ARTIFACT_DIR: "~/art" }, home),
    path.join(home, "art"),
  );
  assert.equal(
    resolveArtifactsDir({ JAVINFO_CARD_DIR: "~/legacy-art" }, home),
    path.join(home, "legacy-art"),
  );
  // bare ~ and nested paths
  assert.equal(resolveArtifactsDir({ JAVINFO_ARTIFACT_DIR: "~" }, home), home);
  assert.equal(
    resolveArtifactsDir({ JAVINFO_ARTIFACT_DIR: "~/a/b" }, home),
    path.join(home, "a", "b"),
  );
  // ~ elsewhere is not a home reference
  assert.equal(
    resolveArtifactsDir({ JAVINFO_ARTIFACT_DIR: "/srv/~backup" }, home),
    "/srv/~backup",
  );

  // config.toml
  const fromFile = homeWithConfig('artifacts_dir = "~/file-art"\n');
  assert.equal(resolveArtifactsDir({}, fromFile), path.join(fromFile, "file-art"));
  const bareTilde = homeWithConfig('artifacts_dir = "~"\n');
  assert.equal(resolveArtifactsDir({}, bareTilde), bareTilde);
});

test("parseTopLevelStrings reads artifacts_dir (and card_dir alias) before tables", () => {
  assert.equal(parseTopLevelStrings('artifacts_dir = "/srv/a"').artifactsDir, "/srv/a");
  assert.equal(parseTopLevelStrings('card_dir = "/srv/b"').artifactsDir, "/srv/b");
  assert.equal(parseTopLevelStrings('[players]\nartifacts_dir = "/x"').artifactsDir, undefined);
});
