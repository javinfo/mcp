import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_BASE_URL = "https://api.javinfo.dev";
export const ENV_API_KEY = "JAVINFO_API_KEY";
export const ENV_BASE_URL = "JAVINFO_BASE_URL";
// Where cards and oversized answers are written. ENV_ARTIFACTS_DIR wins, then
// config.toml `artifacts_dir`; ENV_LEGACY_CARD_DIR is the older name.
export const ENV_ARTIFACTS_DIR = "JAVINFO_ARTIFACT_DIR";
export const ENV_LEGACY_CARD_DIR = "JAVINFO_CARD_DIR";

export const DEFAULT_ARTIFACT_TTL_HOURS = 24;
export const DEFAULT_ARTIFACT_MAX_FILES = 200;

export type JavinfoConfig = {
  apiKey?: string;
  baseUrl?: string;
  artifactsDir?: string;
  artifactsTtlHours?: number;
  artifactsMaxFiles?: number;
};

/** Config dir: $XDG_CONFIG_HOME/javinfo or ~/.config/javinfo (CLI parity). */
export function configDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return path.join(xdg, "javinfo");
  return path.join(home, ".config", "javinfo");
}

export function configPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  return path.join(configDir(env, home), "config.toml");
}

/**
 * Read top-level scalars only (before the first `[table]`).
 * Matches CLI keys: api_key, base_url, artifacts_dir, artifacts_ttl_hours,
 * artifacts_max_files.
 */
export function parseTopLevelStrings(raw: string): JavinfoConfig {
  const out: JavinfoConfig = {};
  // `artifacts_dir` and the legacy `card_dir` alias map to one field, so the
  // winner cannot be "last line parsed". Give the canonical key precedence
  // regardless of order — same rule as the env pair.
  let fromAlias: string | undefined;
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    if (t.startsWith("[")) break;
    // Quoted strings, or a bare TOML scalar (integers for the prune knobs).
    const m = t.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))\s*(?:#.*)?$/);
    if (!m) continue;
    const key = m[1];
    const val = (m[2] ?? m[3] ?? m[4] ?? "").trim();
    if (key === "api_key" && val) out.apiKey = val;
    if (key === "base_url" && val) out.baseUrl = val;
    if (key === "artifacts_dir" && val) out.artifactsDir = val;
    if (key === "card_dir" && val) fromAlias = val;
    // Pruning knobs: 0 disables that rule.
    if (key === "artifacts_ttl_hours" && val) out.artifactsTtlHours = toNonNegativeInt(val);
    if (key === "artifacts_max_files" && val) out.artifactsMaxFiles = toNonNegativeInt(val);
  }
  // Only fills in when artifacts_dir never appeared at all.
  if (!out.artifactsDir && fromAlias) out.artifactsDir = fromAlias;
  return out;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): JavinfoConfig {
  const file = configPath(env, home);
  if (!fs.existsSync(file)) return {};
  try {
    const raw = fs.readFileSync(file, "utf8");
    return parseTopLevelStrings(raw);
  } catch {
    return {};
  }
}

export function resolveApiKey(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string | null {
  const fromEnv = env[ENV_API_KEY]?.trim();
  if (fromEnv) return fromEnv;
  const fromFile = loadConfig(env, home).apiKey?.trim();
  return fromFile || null;
}

export function resolveBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const fromEnv = env[ENV_BASE_URL]?.trim();
  if (fromEnv) return fromEnv.replace(/\/+$/, "");
  const fromFile = loadConfig(env, home).baseUrl?.trim();
  if (fromFile) return fromFile.replace(/\/+$/, "");
  return DEFAULT_BASE_URL;
}

/**
 * Directory for tool artifacts (share cards, spilled JSON). Precedence: env
 * (JAVINFO_ARTIFACT_DIR, then the legacy JAVINFO_CARD_DIR) → config.toml
 * `artifacts_dir` (or `card_dir`) → <tmpdir>/javinfo-<uid>.
 *
 * The default is per-user: a shared <tmpdir>/javinfo is a predictable,
 * world-writable path that collides between users on the same machine.
 */
export function resolveArtifactsDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  for (const name of [ENV_ARTIFACTS_DIR, ENV_LEGACY_CARD_DIR]) {
    const fromEnv = env[name]?.trim();
    if (fromEnv) return expandHome(fromEnv, home);
  }
  const fromFile = loadConfig(env, home).artifactsDir?.trim();
  if (fromFile) return expandHome(fromFile, home);
  return defaultArtifactsDir();
}

/** Per-user default: <tmpdir>/javinfo-<uid>, or <tmpdir>/javinfo off POSIX. */
export function defaultArtifactsDir(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  return path.join(os.tmpdir(), uid != null ? `javinfo-${uid}` : "javinfo");
}

/** Expand a leading `~` (alone, `~/…` or `~\…`) with the caller's `home`. */
export function expandHome(dir: string, home: string = os.homedir()): string {
  if (dir === "~") return home;
  if (dir.startsWith("~/") || dir.startsWith("~\\")) return path.join(home, dir.slice(2));
  return dir;
}

/** Unquoted integers are allowed for the numeric keys; anything odd is ignored. */
function toNonNegativeInt(raw: string): number | undefined {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

/**
 * Prune policy for tool artifacts: drop anything older than `ttlHours`, then keep
 * only the newest `maxFiles`. 0 disables a rule. Defaults: 24h / 200 files.
 */
export function resolveArtifactPrune(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): { ttlHours: number; maxFiles: number } {
  const cfg = loadConfig(env, home);
  return {
    ttlHours: cfg.artifactsTtlHours ?? DEFAULT_ARTIFACT_TTL_HOURS,
    maxFiles: cfg.artifactsMaxFiles ?? DEFAULT_ARTIFACT_MAX_FILES,
  };
}

/**
 * If env has a key and config.toml has no non-empty api_key, write/merge it
 * (mode 0600 on Unix). Never overwrites an existing non-empty key.
 * Returns true if a write occurred.
 */
export function seedApiKeyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): boolean {
  const envKey = env[ENV_API_KEY]?.trim();
  if (!envKey) return false;

  const file = configPath(env, home);
  let raw = "";
  if (fs.existsSync(file)) {
    raw = fs.readFileSync(file, "utf8");
    const existing = parseTopLevelStrings(raw).apiKey?.trim();
    if (existing) return false;
  }

  const next = mergeApiKeyIntoToml(raw, envKey);
  const dir = configDir(env, home);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, next, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // non-Unix or restricted FS — best-effort
  }
  return true;
}

/** Insert or replace top-level api_key without clobbering the rest of the file. */
export function mergeApiKeyIntoToml(raw: string, apiKey: string): string {
  const line = `api_key = "${escapeTomlBasic(apiKey)}"`;
  if (!raw.trim()) return `${line}\n`;

  const lines = raw.split(/\r?\n/);
  let replaced = false;
  let inTable = false;
  const out: string[] = [];

  for (const row of lines) {
    const t = row.trim();
    if (t.startsWith("[")) inTable = true;
    if (
      !inTable &&
      !replaced &&
      /^api_key\s*=/.test(t) &&
      !t.startsWith("#")
    ) {
      out.push(line);
      replaced = true;
      continue;
    }
    out.push(row);
  }

  if (!replaced) {
    // Prepend so it stays top-level before any [players] table.
    const body = out.join("\n").replace(/^\n+/, "");
    return `${line}\n${body.endsWith("\n") || body === "" ? body : body + "\n"}`;
  }
  return out.join("\n").endsWith("\n") ? out.join("\n") : out.join("\n") + "\n";
}

function escapeTomlBasic(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
