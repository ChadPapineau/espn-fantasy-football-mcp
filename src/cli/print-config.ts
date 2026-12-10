// print-config.ts — `eff print-config --client desktop|code` (plan 03 L4, §4.1–§4.3; ADV OBJ-10,
// OBJ-11): the launch configuration with ABSOLUTE paths — `command` = the exact node binary running
// `eff` (process.execPath, which survives version managers and a GUI client's minimal PATH),
// `args[0]` = the absolute `dist/cli.js` — under the config key `espn-fantasy-football`, plus only
// the non-secret settings the server cannot read from config.json (those that came from the
// environment) and EFF_CONFIG_DIR/EFF_CACHE_DIR when overridden. Never a cookie, an API key,
// EFF_CREDENTIAL_STORE/FILE (plan 03 §3) or a test key. Warns when the runtime install sits under a
// file-provider (iCloud) or synced directory, and refuses — exit 1, nothing on stdout — a snippet one
// of whose words holds a terminal control (ruling OQ-1, D-8). Ported from sibling @5daa625, adapted.
import { existsSync } from "node:fs";
import path from "node:path";
import { assertNotSynced, fileProviderMarks, PathSecurityError } from "../config/paths.js";
import type { ConfigKey, LenientConfig } from "../config/schema.js";
import { holdsControl, outputLine, pluginLoads, scanPlugin } from "./client-config.js";
import { EXIT, UsageError } from "./exit.js";
import { distEntry, write, writeLine, type CliIo } from "./io.js";

/** The client-config key (plan 03 §4.1: distinct from the sibling's `fantasy-football`). */
export const SERVER_NAME = "espn-fantasy-football";
/** The sibling's key: doctor #2 says both are installed when it is present (plan 03 §5 #2). */
export const SIBLING_SERVER_NAME = "fantasy-football";
/**
 * This package's `package.json` `name`: a client entry whose `dist/cli.js` sits under a root of
 * this name launches this server, whatever its key (client-config.ts `launchOf`).
 */
export const PACKAGE_NAME = "espn-fantasy-football-mcp";
/** The sibling's (the Yahoo server's) `package.json` `name`: its entries, under any key, are not ours. */
export const SIBLING_PACKAGE_NAME = "fantasy-football-mcp";
/** The Claude Code plugin (`.claude-plugin/plugin.json` `name`) and its marketplace (this repo). */
export const PLUGIN_NAME = "espn-fantasy-football";
export const MARKETPLACE_NAME = "espn-fantasy-football-mcp";
/** The id `claude plugin install|uninstall` takes. */
export const PLUGIN_ID = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;
/**
 * The plugin's server as Claude Code 2.1.308 names it (`plugin:<plugin>:<server>`), the key
 * `/mcp disable` writes to a project's `disabledMcpServers` (client-config.ts `SessionView`).
 */
export const PLUGIN_SERVER_KEY = `plugin:${PLUGIN_NAME}:${SERVER_NAME}`;
/** The clients `print-config` knows. */
export const CLIENTS = ["desktop", "code"] as const;
export type Client = (typeof CLIENTS)[number];

/** A launch configuration: an absolute command, absolute args, and non-secret env. */
export interface LaunchSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/** The server-scope keys copied when they came from the environment (never secrets/credential keys). */
const COPIED_FROM_ENV: readonly ConfigKey[] = [
  "ESPN_LEAGUE_ID",
  "ESPN_SEASON",
  "ESPN_TEAM_ID",
  "EFF_TOOLSET",
  "EFF_SEEDING_MODE",
  "EFF_WEATHER_SOURCE",
  "EFF_ESPN_ZERO_Q",
  "EFF_INTEGRITY",
  "EFF_MEDIAN_GAME",
  "EFF_PROBE_LEAGUE_ID",
  "EFF_ESPN_READ_HOST",
];

function resolvedValue(config: LenientConfig, key: ConfigKey): string | null {
  switch (key) {
    case "ESPN_LEAGUE_ID":
      return config.leagueId;
    case "ESPN_SEASON":
      return String(config.season);
    case "ESPN_TEAM_ID":
      return config.teamId === null ? null : String(config.teamId);
    case "EFF_TOOLSET":
      return config.toolset;
    case "EFF_SEEDING_MODE":
      return config.seedingMode;
    case "EFF_WEATHER_SOURCE":
      return config.weatherSource;
    case "EFF_ESPN_ZERO_Q":
      return config.espnZeroQ;
    case "EFF_INTEGRITY":
      return config.integrity;
    case "EFF_MEDIAN_GAME":
      return config.medianGame;
    case "EFF_PROBE_LEAGUE_ID":
      return config.probeLeagueId;
    case "EFF_ESPN_READ_HOST":
      return config.espnReadHost;
    default:
      return null;
  }
}

/**
 * The non-secret server keys whose value came from the ENVIRONMENT (the ones a launched process
 * cannot read from config.json). Shared by the client's env block (here) and every launchd plist
 * (src/cli/launchd.ts jobEnv), so the server and the jobs run on one configuration (plan 06 §2).
 */
export function envSourcedServerKeys(config: LenientConfig): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of COPIED_FROM_ENV) {
    if (config.origins[key] !== "env") continue;
    const v = resolvedValue(config, key);
    if (v !== null) env[key] = v;
  }
  return env;
}

/** The env block: EFF_LOG_LEVEL always; env-sourced non-secret keys; the dir overrides. */
export function launchEnv(config: LenientConfig): Record<string, string> {
  const env: Record<string, string> = envSourcedServerKeys(config);
  if (config.origins.EFF_CONFIG_DIR === "env") env.EFF_CONFIG_DIR = config.configDir;
  if (config.origins.EFF_CACHE_DIR === "env") env.EFF_CACHE_DIR = config.cacheDir;
  env.EFF_LOG_LEVEL = config.logLevel;
  return env;
}

/** `dist/cli.js` is missing: the package has not been built. */
export class MissingBuildError extends Error {
  readonly entry: string;
  constructor(entry: string) {
    super("dist/cli.js does not exist — run `npm run build` first");
    this.name = "MissingBuildError";
    this.entry = entry;
  }
}

/** The launch spec for `serve` (throws MissingBuildError for an unbuilt checkout). */
export function launchSpec(
  io: Pick<CliIo, "execPath" | "packageRoot">,
  config: LenientConfig,
  subcommand: readonly string[] = ["serve"],
): LaunchSpec {
  const entry = distEntry(io.packageRoot);
  if (!path.isAbsolute(io.execPath) || !path.isAbsolute(entry))
    throw new Error("print-config: node and dist/cli.js paths must be absolute");
  if (!existsSync(entry)) throw new MissingBuildError(entry);
  return { command: io.execPath, args: [entry, ...subcommand], env: launchEnv(config) };
}

/** The Claude Desktop `mcpServers` snippet (plan 03 §4.1). */
export function desktopSnippet(spec: LaunchSpec): string {
  const snippet = {
    mcpServers: {
      [SERVER_NAME]: { command: spec.command, args: [...spec.args], env: { ...spec.env } },
    },
  };
  return JSON.stringify(snippet, null, 2);
}

const SHELL_SAFE = /^[A-Za-z0-9_/.:=@%+,-]+$/;

/** Quotes one word for a POSIX shell (single quotes; `'` → `'\''`). */
export function shellQuote(word: string): string {
  if (word !== "" && SHELL_SAFE.test(word)) return word;
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * The `claude mcp add` command line (plan 03 §4.2): user scope; `--` separates the command. The
 * server NAME comes right after `add`, before every option: Claude Code's `-e, --env <env...>` is
 * variadic, so a name placed after the `--env` pairs is swallowed as one more `K=V` value and the
 * whole command is refused ("Invalid environment variable format") — `claude mcp add --help` puts
 * the name first.
 */
export function codeCommand(spec: LaunchSpec): string {
  const words = ["claude", "mcp", "add", SERVER_NAME, "--scope", "user", "--transport", "stdio"];
  for (const [k, v] of Object.entries(spec.env)) words.push("--env", `${k}=${v}`);
  words.push("--", spec.command, ...spec.args);
  return words.map(shellQuote).join(" ");
}

/** Where Claude Desktop's config lives (plan 03 §4.1 A-7 — doctor accepts --client-config). */
export function desktopConfigPath(home: string): string {
  return path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
}

/** Claude Code's user config (plan 03 §4.2: `--scope user` stores the entry in ~/.claude.json). */
export function codeConfigPath(home: string): string {
  return path.join(home, ".claude.json");
}

/**
 * Why the runtime install is in a bad place (plan 03 §4.1 ADV OBJ-10): the directory holding
 * `dist/cli.js` (or an ancestor below home) carries a file-provider xattr, or sits in a synced folder
 * by name. Empty when fine; a reader failure is reported as one finding (fail loud, not silent).
 */
export function runtimeLocationProblems(
  io: Pick<CliIo, "home" | "xattr">,
  entry: string,
): string[] {
  const dir = path.dirname(entry);
  const out: string[] = [];
  try {
    const marks = fileProviderMarks(dir, io.home, io.xattr, "runtime install");
    for (const m of marks.slice(0, 3))
      out.push(`${m.path} carries the file-provider attribute ${m.attr}`);
  } catch (e) {
    out.push(
      e instanceof PathSecurityError ? `${dir}: ${e.detail}` : `${dir}: could not be checked`,
    );
  }
  try {
    assertNotSynced(dir, io.home, "runtime install");
  } catch (e) {
    if (e instanceof PathSecurityError) out.push(`${dir}: ${e.detail}`);
  }
  return out;
}

/**
 * Where a runtime install goes instead of a synced folder (plan 03 §4.1, §4.3; README "Install from a
 * release"; Stage C finding ci-release-workflow-missing): a clone outside it, or a release tarball
 * unpacked outside it and installed from the lockfile it carries. Never `npm install -g` of the
 * `.tgz`: npm then resolves the dependencies from the registry and never reads the tarball's
 * npm-shrinkwrap.json. Shared by print-config, install-launchd and doctor #2.
 */
export const RUNTIME_LOCATION_FIX =
  "use a clone outside it (e.g. ~/Developer/…), or unpack a release tarball outside it and install its locked tree there (`npm ci --omit=dev --ignore-scripts`; README, Install from a release)";

/** The warning lines for a runtime install under a file-provider or synced directory. */
export function runtimeLocationWarning(problems: readonly string[]): string[] {
  if (problems.length === 0) return [];
  return [
    "eff print-config: warning: the runtime install is under a file-provider (iCloud) or synced directory:",
    ...problems.map((p) => `  ${p}`),
    `  iCloud eviction breaks launches silently — ${RUNTIME_LOCATION_FIX} (plan 03 §4.1).`,
  ];
}

/** The env keys whose value is a path of this install, named in print-config's refusal. */
const PATH_ENV = new Set(["EFF_CONFIG_DIR", "EFF_CACHE_DIR"]);

/**
 * The words of a launch spec that hold a terminal control (`holdsControl`), as the refusal names
 * them: the node binary and dist/cli.js by their path, a directory override by its key and path, any
 * other env value by its key alone (a league id is never echoed).
 */
export function controlledWords(spec: LaunchSpec): string[] {
  const out: string[] = [];
  if (holdsControl(spec.command)) out.push(`the node binary (${spec.command})`);
  for (const a of spec.args) if (holdsControl(a)) out.push(`the argument (${a})`);
  for (const [k, v] of Object.entries(spec.env))
    if (holdsControl(k) || holdsControl(v))
      out.push(
        PATH_ENV.has(k) ? `${k} (${v})` : `the value of ${holdsControl(k) ? "an env key" : k}`,
      );
  return out;
}

/**
 * `eff print-config`: the snippet on stdout; where to paste it and any warning on stderr — each
 * warning passed through the log redaction, then its terminal controls escaped, as doctor's and
 * uninstall's lines are (`outputLine`; rulings D-6, D-8: a path is shown, never acted on, and a
 * credential-shaped word in it is pseudonymized — round-11 VR10-1). A snippet one of whose words
 * holds a terminal control is never printed (ruling OQ-1).
 */
export async function printConfig(
  io: CliIo,
  config: LenientConfig,
  client: string | undefined,
): Promise<number> {
  if (client === undefined || !(CLIENTS as readonly string[]).includes(client))
    throw new UsageError("print-config needs --client desktop or --client code");
  const warn = (line: string): Promise<void> => writeLine(io.stderr, outputLine(line));
  let spec: LaunchSpec;
  try {
    spec = launchSpec(io, config);
  } catch (e) {
    if (e instanceof MissingBuildError) {
      await warn(`eff print-config: ${e.message} (expected ${e.entry})`);
      return EXIT.error;
    }
    throw e;
  }
  // a word of the snippet holding a terminal control: refused, nothing on stdout — the snippet
  // would run otherwise than it shows (ruling OQ-1, D-8); the path named escaped, a value never
  const controlled = controlledWords(spec);
  if (controlled.length > 0) {
    await warn(
      `eff print-config: ${controlled.join(", ")} ${controlled.length === 1 ? "holds" : "hold"} a terminal control character, which no command or config shows as it runs, so no snippet is printed: run eff from an install, node binary and directories whose paths hold none`,
    );
    return EXIT.error;
  }
  const text = client === "desktop" ? desktopSnippet(spec) : codeCommand(spec);
  await write(io.stdout, `${text}\n`);
  for (const l of runtimeLocationWarning(runtimeLocationProblems(io, spec.args[0] ?? "")))
    await warn(l);
  if (config.leagueId === null)
    await warn(
      "eff print-config: ESPN_LEAGUE_ID is not set: add it to the env block above or to config.json before starting the server.",
    );
  await warn(
    client === "desktop"
      ? `eff print-config: merge the mcpServers entry into ${desktopConfigPath(io.home)}, then restart Claude Desktop.`
      : "eff print-config: run the command above in a terminal (user scope, so nothing lands in a repository's .mcp.json).",
  );
  // the plugin registers the server in Claude Code itself: this entry beside it is the duplicate
  // the README forbids (Stage C finding doctor-plugin-install-invisible) — when Claude Code can load
  // the plugin; one it cannot load is said as that (verifier F3), and one from a registry doctor
  // cannot judge as a question `claude plugin list` answers (MK-1)
  const plugin = client === "code" ? scanPlugin(io.home) : null;
  if (plugin?.enabled === true) {
    const loads = pluginLoads(plugin.origin);
    await warn(
      loads === "yes"
        ? `eff print-config: warning: the ${PLUGIN_ID} plugin is installed and enabled — it registers this server in Claude Code already. Adding the entry above beside it starts two servers and lists every tool twice: use it only instead of the plugin (\`claude plugin uninstall ${PLUGIN_ID}\` first).`
        : loads === "unknown"
          ? `eff print-config: warning: the ${PLUGIN_ID} plugin is enabled, but doctor cannot tell whether Claude Code loads it (\`eff doctor\` row 2 says why): \`claude plugin list\` shows it — if it is loaded, adding the entry above beside it starts two servers: use it only instead of the plugin (\`claude plugin uninstall ${PLUGIN_ID}\` first).`
          : `eff print-config: warning: the ${PLUGIN_ID} plugin is enabled, but Claude Code cannot load it (\`eff doctor\` row 2 says why): re-add its marketplace, or \`claude plugin uninstall ${PLUGIN_ID}\` before using the entry above — never both.`,
    );
  }
  return EXIT.ok;
}
