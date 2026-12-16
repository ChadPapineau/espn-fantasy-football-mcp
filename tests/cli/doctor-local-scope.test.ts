// doctor-local-scope.test.ts — `eff doctor` rows #2/#3 find a Claude Code registration at LOCAL
// scope (`claude mcp add --scope local`: `projects["<abs dir>"].mcpServers` in ~/.claude.json) as
// well as at user scope (plan 03 §4.2, §5 #2/#3). Ported from sibling @9b25e8c (QA-2-063, register
// entry @86db95d), adapted: ESPN's doctor models sessions (a local entry counts only where its
// directory exists — F2), so each of the sibling's cases is pinned here against that model. The two
// gaps the port found are fixed: a bad local-scope entry's fix said only "the output of
// `eff print-config --client code`", which adds at USER scope and leaves the narrower local entry
// starting in its folder; and a `projects` key in Claude DESKTOP's config was read as Claude Code
// local scope. Every file lives in a sandbox HOME; paths and values are placeholders.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanClientConfig } from "../../src/cli/client-config.js";
import { checkClientSecrecy, checkLaunchConfig } from "../../src/cli/doctor.js";
import { fakePackage, makeIo, sandbox, type Sandbox } from "./helpers.js";

const KEY = "espn-fantasy-football";
let sb: Sandbox;
afterEach(() => {
  sb.cleanup();
});

/** A built copy of this package and a valid entry of ours launching it. */
function ours(s: Sandbox): Record<string, unknown> {
  const pkg = fakePackage(s);
  writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "espn-fantasy-football-mcp" }),
  );
  return {
    type: "stdio",
    command: process.execPath,
    args: [path.join(pkg, "dist", "cli.js"), "serve"],
  };
}
/** A project directory Claude Code records (made, so a session there exists). */
function folder(s: Sandbox, name: string, make = true): string {
  const d = path.join(s.dir, "folders", name);
  if (make) mkdirSync(d, { recursive: true });
  return d;
}
/** Writes ~/.claude.json in the sandbox HOME and scans it. */
function scan(s: Sandbox, doc: unknown) {
  const f = path.join(s.home, ".claude.json");
  writeFileSync(f, JSON.stringify(doc), { mode: 0o600 });
  return scanClientConfig("code", f);
}
const NO_ENTRY = /has no `espn-fantasy-football` entry/;

describe("rows #2/#3: Claude Code user and local scope (sibling QA-2-063)", () => {
  it("user scope only: found at the top level, said as user scope, row 2 ok", async () => {
    sb = sandbox();
    const sc = scan(sb, { mcpServers: { [KEY]: ours(sb) } });
    expect(sc.entries.map((e) => [e.scope, e.dir])).toEqual([["user", null]]);
    const r = await checkLaunchConfig(makeIo(sb), [sc]);
    expect(r.status).toBe("ok");
    expect(r.details).toContain("code (user scope): entry ok");
  });

  it("local scope only: found under projects[<dir>] with its scope and directory, never 'no client is configured'", async () => {
    sb = sandbox();
    const dir = folder(sb, "advisor");
    const sc = scan(sb, {
      projects: {
        [folder(sb, "other")]: { allowedTools: [], mcpServers: {} },
        [dir]: { allowedTools: [], mcpServers: { [KEY]: ours(sb) } },
      },
    });
    expect(sc.entries.map((e) => [e.scope, e.dir, e.absent])).toEqual([["local", dir, false]]);
    const r = await checkLaunchConfig(makeIo(sb), [sc]);
    expect(r.status).toBe("ok");
    expect(r.message).toMatch(/^1 client registration/);
    expect(r.details).toContain(`code (local scope, ${dir}): entry ok`);
    expect(r.details.join("\n")).not.toMatch(NO_ENTRY);
    expect(checkClientSecrecy([sc]).status).not.toBe("fail");
  });

  it("local scope of another project no session runs in (its directory is gone, or a relative key): said, not counted", async () => {
    sb = sandbox();
    const gone = folder(sb, "gone", false);
    const sc = scan(sb, {
      projects: {
        [gone]: { mcpServers: { [KEY]: ours(sb) } },
        "relative/folder": { mcpServers: { [KEY]: ours(sb) } },
      },
    });
    expect(sc.entries.every((e) => e.absent)).toBe(true);
    const r = await checkLaunchConfig(makeIo(sb), [sc]);
    expect(r.status).toBe("warn");
    expect(r.message).toBe("no client is configured to launch this server");
    const t = r.details.join("\n");
    expect(t).toContain(`code (local scope, ${gone}): recorded for ${gone}, which does not exist`);
    expect(t).toContain("code (local scope, relative/folder): recorded for relative/folder");
    expect(t).not.toMatch(/entry ok/);
  });

  it("both scopes: every entry found with its own scope, both counted", async () => {
    sb = sandbox();
    const a = folder(sb, "a");
    const sc = scan(sb, {
      mcpServers: { [KEY]: ours(sb), unrelated: { command: "/x" } },
      projects: { [a]: { mcpServers: { [KEY]: ours(sb) } } },
    });
    expect(sc.entries.map((e) => [e.scope, e.dir])).toEqual([
      ["user", null],
      ["local", a],
    ]);
    const r = await checkLaunchConfig(makeIo(sb), [sc]);
    expect(r.message).toMatch(/^2 client registrations/);
    expect(r.details).toEqual(
      expect.arrayContaining(["code (user scope): entry ok", `code (local scope, ${a}): entry ok`]),
    );
  });

  it("a bad local-scope entry fails naming its scope and directory, and the fix says to re-run there with --scope local", async () => {
    sb = sandbox();
    const dir = folder(sb, "advisor");
    const good = ours(sb);
    const bad = { ...good, command: "node" };
    const r = await checkLaunchConfig(makeIo(sb), [
      scan(sb, { projects: { [dir]: { mcpServers: { [KEY]: bad } } } }),
    ]);
    expect(r.status).toBe("fail");
    expect(r.details).toContain(
      `code (local scope, ${dir}): \`command\` is not an absolute path (GUI clients have no shell PATH)`,
    );
    // `eff print-config --client code` adds at user scope; the local entry would still start there
    expect(r.fix).toContain("in its folder with `--scope local` in place of `--scope user`");
    // the same bad entry at user scope: no local-scope hint
    const u = await checkLaunchConfig(makeIo(sb), [scan(sb, { mcpServers: { [KEY]: bad } })]);
    expect(u.status).toBe("fail");
    expect(u.fix).not.toContain("--scope local");
  });

  it("neither scope: warn, 'no client is configured'", async () => {
    sb = sandbox();
    const sc = scan(sb, {
      mcpServers: { other: { command: "/x" } },
      projects: { [folder(sb, "a")]: { mcpServers: { another: { command: "/y" } } } },
    });
    expect(sc.entries).toEqual([]);
    const r = await checkLaunchConfig(makeIo(sb), [sc]);
    expect(r.status).toBe("warn");
    expect(r.message).toBe("no client is configured to launch this server");
    expect(r.details.join("\n")).toMatch(NO_ENTRY);
  });

  it("malformed shapes are skipped, never thrown on; a directory name reaches the row with its controls escaped", async () => {
    sb = sandbox();
    const entry = ours(sb);
    for (const projects of [null, "x", 7, [{ mcpServers: { [KEY]: entry } }]]) {
      const sc = scan(sb, { projects });
      expect(sc, JSON.stringify(projects)).toMatchObject({ state: "ok", entries: [], others: 0 });
    }
    const a = folder(sb, "a");
    const weird = folder(sb, "w\u001b[2J\u0007b‮c");
    const projects: Record<string, unknown> = {
      [path.join(a, "null")]: null,
      [path.join(a, "array")]: [1],
      [path.join(a, "str")]: "x",
      [path.join(a, "servers-array")]: { mcpServers: [entry] },
      [path.join(a, "servers-str")]: { mcpServers: "x" },
      [a]: { mcpServers: { [KEY]: "x" } },
      [weird]: { mcpServers: { [KEY]: entry } },
    };
    // an own "__proto__" key, as JSON.parse makes one: a relative key, no session
    Object.defineProperty(projects, "__proto__", {
      value: { mcpServers: { [KEY]: entry } },
      enumerable: true,
    });
    const sc = scan(sb, { projects });
    expect(sc.state).toBe("ok");
    expect(sc.entries.filter((e) => !e.absent).map((e) => e.dir)).toEqual([weird]);
    const r = await checkLaunchConfig(makeIo(sb), [sc]);
    expect(r.status).toBe("ok");
    expect(r.message).toMatch(/^1 client registration/);
    for (const line of [r.message, r.fix ?? "", ...r.details])
      expect(line).not.toMatch(/[\u0000-\u001f\u007f‮]/u);
    expect(r.details.join("\n")).toContain("w\\u{1b}[2J\\u{7}b\\u{202e}c): entry ok");
    writeFileSync(path.join(sb.home, ".claude.json"), "{not json");
    expect(scanClientConfig("code", path.join(sb.home, ".claude.json")).state).toBe("invalid");
  });

  it("Claude Desktop has no local scope: a `projects` key in its config is not read", () => {
    sb = sandbox();
    const f = path.join(sb.dir, "desktop.json");
    writeFileSync(
      f,
      JSON.stringify({ projects: { [folder(sb, "a")]: { mcpServers: { [KEY]: ours(sb) } } } }),
    );
    expect(scanClientConfig("desktop", f).entries).toEqual([]);
  });

  it("row 3 still reads a cookie under Claude Desktop's `projects` key: it registers nothing, but it is plaintext on disk (plan 03 §5 #3)", () => {
    sb = sandbox();
    const f = path.join(sb.dir, "desktop.json");
    const a = folder(sb, "a");
    const b = folder(sb, "b");
    writeFileSync(
      f,
      JSON.stringify({
        mcpServers: { top: { command: "/bin/true", env: { PLAIN: "1" } } },
        projects: {
          [a]: {
            mcpServers: {
              [KEY]: { ...ours(sb), env: { ESPN_S2: "x" } },
              other: { command: "/bin/true", env: { SWID: "x" } },
            },
          },
          [b]: { mcpServers: { more: { command: "/bin/true", env: { SWID: "x" } } } },
        },
      }),
    );
    const sc = scanClientConfig("desktop", f);
    // registration reads the top level only
    expect(sc.entries).toEqual([]);
    expect(sc.others).toBe(1);
    expect(sc.held.map((h) => h.name)).toEqual(["top"]);
    // secrecy reads every map, in file order; the projects ones are marked as never read by Desktop
    expect(sc.envBlocks.map((x) => [x.name, x.ours, x.dir, x.scope, x.desktopProjects])).toEqual([
      ["top", false, null, "desktop", undefined],
      [KEY, true, a, "desktop", true],
      ["other", false, a, "desktop", true],
      ["more", false, b, "desktop", true],
    ]);
    const r = checkClientSecrecy([sc]);
    expect(r.status).toBe("config");
    expect(r.details).toEqual([
      `desktop (projects key ${a}, which Claude Desktop never reads): an env key named like an ESPN cookie`,
      `desktop (projects key ${b}, which Claude Desktop never reads): an env key named like an ESPN cookie`,
    ]);
    // without the cookies, the same file is clean
    writeFileSync(
      f,
      JSON.stringify({
        projects: { [a]: { mcpServers: { other: { command: "/bin/true", env: { A: "1" } } } } },
      }),
    );
    expect(checkClientSecrecy([scanClientConfig("desktop", f)]).status).toBe("ok");
    // Claude Code's projects key is local scope, never marked as Desktop's
    const code = scan(sb, {
      projects: { [a]: { mcpServers: { other: { command: "/bin/true", env: { SWID: "x" } } } } },
    });
    expect(code.envBlocks.map((x) => [x.scope, x.desktopProjects])).toEqual([["local", undefined]]);
    expect(checkClientSecrecy([code]).details).toEqual([
      `code (local scope, ${a}): an env key named like an ESPN cookie`,
    ]);
  });
});
