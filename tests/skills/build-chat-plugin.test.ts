// build-chat-plugin.test.ts — scripts/skills/build-chat-plugin.mjs, the Claude chat plugin build
// (README "Claude Desktop chat: the Skills"; plan 09 §4's copy-install tree, research 06 §C.3 item 3).
// The transform is build-skills' copy-install one with spec-only frontmatter, string metadata and two
// description variants; every rule of the validator fails on a crafted bad bundle; the zip writer
// round-trips through an independent parser (names, sizes, CRCs, every fixed field), and the reader
// refuses each field a zip crafted here differs in, before it inflates anything; a build or a check
// never writes skills/. Adversarial by default (plan 05 §2): every bad case mutates a private copy.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHAT_PLUGIN_NAME,
  DESCRIPTION_CAPS,
  MAX_BYTES,
  MAX_FILES,
  PLUGIN_KEYS,
  SHORT_DESCRIPTIONS,
  ZIP_NAMES,
  buildChatPlugin,
  bundleFromZip,
  bundleZip,
  chatBundles,
  chatSkillMd,
  checkChatPlugin,
  fullDescription,
  linkTargets,
  main,
  readTree,
  readZip,
  validateBundle,
  writeZip,
} from "../../scripts/skills/build-chat-plugin.mjs";
import { buildSkills, copyInstallText } from "../../scripts/skills/build-skills.mjs";
import { parseFrontmatter, readManifest } from "../../scripts/skills/_lib.mjs";
import {
  OTHER_PLATFORM_RE,
  PLATFORM_PHRASE,
  tokenize,
} from "../../scripts/skills/check-skills.mjs";
import { ROOT, SKILLS, tempRepo, type TempRepo } from "./helpers.js";

const SCRIPT = path.join(ROOT, "scripts", "skills", "build-chat-plugin.mjs");
const REFS = { plugin: readManifest(ROOT).plugin, skills: SKILLS };
const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
const PKG_VERSION = String(readJson(path.join(ROOT, "package.json")).version);
const CC_PLUGIN = readJson(path.join(ROOT, ".claude-plugin", "plugin.json"));
const THIRD_PERSON_RE = /\b(?:I|I'm|me|my|mine|we|our|us|you|your|yours)\b/i;
const skillMd = (s: string): string => `skills/espn-${s}/SKILL.md`;
const str = (b: Buffer | undefined): string => (b ?? Buffer.alloc(0)).toString("utf8");
/** Characters as the caps count them: code points. */
const chars = (s: string): number => Array.from(s).length;
/** A frontmatter value that must be a string. */
function fmString(v: unknown): string {
  if (typeof v !== "string") throw new Error(`not a string: ${JSON.stringify(v)}`);
  return v;
}

let repo: TempRepo | undefined;
const dirs: string[] = [];
afterEach(() => {
  repo?.cleanup();
  repo = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
/**
 * A temp repository with what the chat build reads (helpers' copy plus the Claude Code manifest and
 * a marketplace catalogue listing the committed chat copy, which the CLI writes and checks too).
 */
function fresh(): TempRepo {
  repo = tempRepo();
  repo.write(
    ".claude-plugin/plugin.json",
    readFileSync(path.join(ROOT, ".claude-plugin", "plugin.json"), "utf8"),
  );
  repo.write(".claude-plugin/marketplace.json", TEMP_MARKETPLACE);
  return repo;
}
/** A catalogue with the chat copy's entry at a version the build then sets. */
const TEMP_MARKETPLACE = `${JSON.stringify(
  {
    name: "example-marketplace",
    owner: { name: "Example" },
    plugins: [
      {
        name: "espn-fantasy-football-chat",
        source: "./plugins/espn-fantasy-football-chat",
        description: "The decision Skills for Claude chat.",
        version: "0.0.0",
        license: "MIT",
      },
    ],
  },
  null,
  2,
)}\n`;
function tempDir(): string {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), "eff-chat-")));
  dirs.push(d);
  return d;
}
function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
/** sha256 of every file under `dir`, by POSIX path (symlinks by their target text). */
function treeHash(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const full = path.join(d, name);
      const st = statSync(full);
      if (st.isDirectory()) visit(full);
      else
        out[path.relative(dir, full).split(path.sep).join("/")] = createHash("sha256")
          .update(readFileSync(full))
          .digest("hex");
    }
  };
  visit(dir);
  return out;
}
/** A copy of `files` with `rel` replaced by `fn` of its text (the file must exist). */
function mutate(
  files: ReadonlyMap<string, Buffer>,
  rel: string,
  fn: (s: string) => string,
): Map<string, Buffer> {
  const cur = files.get(rel);
  if (cur === undefined) throw new Error(`mutate: no ${rel}`);
  const next = fn(cur.toString("utf8"));
  if (next === cur.toString("utf8")) throw new Error(`mutate: ${rel} unchanged`);
  return new Map([...files, [rel, Buffer.from(next)]]);
}
const withFile = (files: ReadonlyMap<string, Buffer>, rel: string, body: string | Buffer) =>
  new Map([...files, [rel, typeof body === "string" ? Buffer.from(body) : body]]);
const without = (files: ReadonlyMap<string, Buffer>, rel: string) =>
  new Map([...files].filter(([k]) => k !== rel));
/** The bundle's description line of one SKILL.md replaced. */
const withDescription = (files: ReadonlyMap<string, Buffer>, s: string, d: string) =>
  mutate(files, skillMd(s), (t) => t.replace(/^description: .*$/m, `description: ${d}`));

const GOOD = chatBundles({ root: ROOT });

describe("the transform (the copy-install form, spec-only frontmatter, two variants)", () => {
  it("builds clean from the committed skills/ — 13 Skills named espn-<name> and one manifest", () => {
    expect(GOOD.errors).toEqual([]);
    expect(GOOD.skills).toEqual([...SKILLS]);
    for (const variant of [GOOD.full, GOOD.short]) {
      const tops = new Set([...variant.keys()].map((k) => k.split("/").slice(0, 2).join("/")));
      expect([...tops].sort()).toEqual(
        [".claude-plugin/plugin.json", ...SKILLS.map((s) => `skills/espn-${s}`)].sort(),
      );
      for (const k of variant.keys()) {
        expect(k, k).toMatch(
          /^(?:\.claude-plugin\/plugin\.json|skills\/espn-[a-z-]+\/(?:SKILL\.md|references\/[a-z0-9-]+\.md))$/,
        );
        expect(k.split("/"), k).not.toContain("evals");
      }
      expect(variant.has(".mcp.json")).toBe(false);
    }
    // the two variants hold the same files and differ only in the SKILL.md description lines
    expect([...GOOD.short.keys()].sort()).toEqual([...GOOD.full.keys()].sort());
    for (const [k, v] of GOOD.full) {
      const other = str(GOOD.short.get(k));
      if (!k.endsWith("/SKILL.md")) expect(other, k).toBe(str(v));
      else
        expect(other.replace(/^description: .*$/m, "")).toBe(
          str(v).replace(/^description: .*$/m, ""),
        );
    }
  });

  it("keeps the body and every reference exactly as build-skills --copy-out writes them", () => {
    const t = fresh();
    const out = t.p("dist/skills-copy");
    expect(buildSkills({ root: t.root, copyOut: out }).errors).toEqual([]);
    for (const s of SKILLS) {
      const copy = readFileSync(path.join(out, `espn-${s}`, "SKILL.md"), "utf8");
      const body = (text: string) =>
        text
          .split("\n")
          .slice(parseFrontmatter(text).end + 1)
          .join("\n");
      expect(body(str(GOOD.full.get(skillMd(s)))), s).toBe(body(copy));
      expect(body(str(GOOD.short.get(skillMd(s)))), s).toBe(body(copy));
      const refs = readdirSync(path.join(out, `espn-${s}`, "references")).sort();
      const mine = [...GOOD.full.keys()]
        .filter((k) => k.startsWith(`skills/espn-${s}/references/`))
        .map((k) => k.split("/").at(-1))
        .sort();
      expect(mine, s).toEqual(refs);
      for (const f of refs)
        expect(str(GOOD.full.get(`skills/espn-${s}/references/${f}`)), `${s}/${f}`).toBe(
          readFileSync(path.join(out, `espn-${s}`, "references", f), "utf8"),
        );
    }
  });

  it("writes spec keys only: name espn-<name>, a quoted description, metadata values as strings", () => {
    for (const [variant, files] of [
      ["full", GOOD.full],
      ["short", GOOD.short],
    ] as const) {
      for (const s of SKILLS) {
        const text = str(files.get(skillMd(s)));
        const fm = parseFrontmatter(text);
        expect(Object.keys(fm.data), `${variant} ${s}`).toEqual([
          "name",
          "description",
          "metadata",
        ]);
        expect(fm.data.name).toBe(`espn-${s}`);
        expect(fm.data.metadata).toEqual({ version: PKG_VERSION, tool_contract: "1" });
        expect(text).toMatch(/^ {2}tool_contract: "1"$/m);
        expect(text).toMatch(/^description: "/m);
        expect(text).not.toMatch(
          /when_to_use|disable-model-invocation|disallowed-tools|argument-hint/,
        );
        // no plugin-qualified Skill reference is left; the slash command and the placeholder stay
        expect(text).not.toMatch(/`espn-fantasy-football:[a-z]/);
      }
    }
  });

  it("full: the description, then ' Use when the user asks: ' and its when_to_use — within 1,024", () => {
    for (const s of SKILLS) {
      const src = parseFrontmatter(readFileSync(path.join(ROOT, "skills", s, "SKILL.md"), "utf8"));
      const want = `${fmString(src.data.description)} Use when the user asks: ${fmString(src.data.when_to_use)}.`;
      expect(fullDescription(fmString(src.data.description), fmString(src.data.when_to_use))).toBe(
        want,
      );
      expect(parseFrontmatter(str(GOOD.full.get(skillMd(s)))).data.description, s).toBe(want);
      expect(chars(want), s).toBeLessThanOrEqual(DESCRIPTION_CAPS.full);
      expect(Buffer.byteLength(want, "utf8"), s).toBeLessThanOrEqual(DESCRIPTION_CAPS.full);
    }
    expect(fullDescription("Does X.", "a, b.")).toBe("Does X. Use when the user asks: a, b.");
  });

  it("short: the reviewed table's text for each Skill", () => {
    for (const s of SKILLS)
      expect(parseFrontmatter(str(GOOD.short.get(skillMd(s)))).data.description, s).toBe(
        SHORT_DESCRIPTIONS[s],
      );
  });

  it("the manifest: this plugin's name, package.json's version, a chat description — no server, no options", () => {
    const pj = JSON.parse(str(GOOD.full.get(".claude-plugin/plugin.json"))) as Record<
      string,
      unknown
    >;
    expect(Object.keys(pj)).toEqual([...PLUGIN_KEYS]);
    expect(pj.name).toBe(CHAT_PLUGIN_NAME);
    expect(pj.name).toBe(CC_PLUGIN.name); // a synced copy then loses to the Claude Code plugin
    expect(pj.version).toBe(PKG_VERSION);
    for (const k of ["author", "homepage", "repository", "license", "keywords"])
      expect(pj[k], k).toEqual(CC_PLUGIN[k]);
    expect(pj.description).not.toBe(CC_PLUGIN.description);
    expect(String(pj.description)).toContain("eff print-config --client desktop");
    expect(pj).not.toHaveProperty("userConfig");
    expect(pj).not.toHaveProperty("mcpServers");
    expect(str(GOOD.short.get(".claude-plugin/plugin.json"))).toBe(
      str(GOOD.full.get(".claude-plugin/plugin.json")),
    );
  });

  it("follows package.json's version and refuses a manifest whose name differs from the plugin's", () => {
    const t = fresh();
    t.editJson("package.json", (j) => {
      j.version = "3.4.5-rc.1";
    });
    expect(buildSkills({ root: t.root }).errors).toEqual([]); // the Skills carry the version too
    const b = chatBundles({ root: t.root });
    expect(b.errors).toEqual([]);
    expect(JSON.parse(str(b.full.get(".claude-plugin/plugin.json")))).toMatchObject({
      version: "3.4.5-rc.1",
    });
    expect(parseFrontmatter(str(b.short.get(skillMd("weekly")))).data.metadata).toEqual({
      version: "3.4.5-rc.1",
      tool_contract: "1",
    });
    t.editJson(".claude-plugin/plugin.json", (j) => {
      j.name = "something-else";
    });
    expect(chatBundles({ root: t.root }).errors.join("\n")).toMatch(/plugin\.json.*name/);
  });

  it("refuses a stale or broken skills/ (run build:skills first) and never fixes it itself", () => {
    const t = fresh();
    t.edit("skills/_shared/references/log.md", "## Log discipline", "## Log discipline (new)");
    const before = treeHash(t.p("skills"));
    const b = chatBundles({ root: t.root });
    expect(b.errors.join("\n")).toMatch(/npm run build:skills/);
    const r = buildChatPlugin({ root: t.root, out: t.p("dist/chat-plugin") });
    expect(r.errors.join("\n")).toMatch(/npm run build:skills/);
    expect(existsSync(t.p("dist/chat-plugin"))).toBe(false);
    expect(treeHash(t.p("skills"))).toEqual(before);
  });

  it("refuses a short table that misses a Skill, names an unknown one, or runs over 200", () => {
    const { weekly: _gone, ...rest } = SHORT_DESCRIPTIONS;
    expect(chatBundles({ root: ROOT, shortDescriptions: rest }).errors.join("\n")).toMatch(
      /no short description for weekly/,
    );
    expect(
      chatBundles({
        root: ROOT,
        shortDescriptions: { ...SHORT_DESCRIPTIONS, draft: "x" },
      }).errors.join("\n"),
    ).toMatch(/short description for draft, which is not a Skill/);
    const long = `${"Does a thing in the user's ESPN league ".repeat(6)}.`;
    const r = buildChatPlugin({
      root: ROOT,
      out: path.join(tempDir(), "out"),
      shortDescriptions: { ...SHORT_DESCRIPTIONS, weekly: long },
    });
    expect(r.errors.join("\n")).toMatch(/short variant's cap is 200/);
    expect(r.written).toEqual([]);
  });

  it("chatSkillMd rewrites the frontmatter only, and quotes what YAML would misread", () => {
    const copy =
      '---\nname: espn-x\ndescription: old\nmetadata:\n  version: "1.0.0"\n  tool_contract: 7\n---\n\n# x: body\n';
    const out = chatSkillMd(copy, 'Says "hi": a, b # not a comment');
    expect(out).toBe(
      '---\nname: espn-x\ndescription: "Says \\"hi\\": a, b # not a comment"\nmetadata:\n  version: "1.0.0"\n  tool_contract: "7"\n---\n\n# x: body\n',
    );
    expect(parseFrontmatter(out).data.description).toBe('Says "hi": a, b # not a comment');
  });
});

describe("the short descriptions (the reviewed table)", () => {
  it("one per Skill, each ≤ 200 characters of plain ASCII, third person, in the user's ESPN league, no XML", () => {
    expect(Object.keys(SHORT_DESCRIPTIONS).sort()).toEqual([...SKILLS]);
    for (const [s, d] of Object.entries(SHORT_DESCRIPTIONS)) {
      expect(chars(d), s).toBeLessThanOrEqual(DESCRIPTION_CAPS.short);
      // plain printable ASCII, so characters, UTF-16 units and UTF-8 bytes agree: which one the
      // upload counts is unknown (an em dash alone is 3 bytes)
      expect(d, s).toMatch(/^[\x20-\x7e]+$/);
      expect(Buffer.byteLength(d, "utf8"), s).toBeLessThanOrEqual(DESCRIPTION_CAPS.short);
      expect(d, s).toContain(PLATFORM_PHRASE);
      expect(d, s).not.toMatch(THIRD_PERSON_RE);
      expect(d, s).not.toMatch(/<\/?[A-Za-z]/);
      // it leads with the Skill's core use: a third-person verb
      expect(d, s).toMatch(/^[A-Z][a-z]+s\b/);
    }
    expect(DESCRIPTION_CAPS).toEqual({ full: 1024, short: 200 });
  });

  // A proxy for "which description claims this request": token overlap weighted by inverse document
  // frequency over the 13 descriptions (check-skills' tokenizer). It is not the model — the full
  // descriptions met plan 09 §5.2's trigger bar in the plugin eval; the short ones are untested there.
  interface Trigger {
    query: string;
    should_trigger: boolean;
  }
  const TRIGGERS: Record<string, Trigger[]> = Object.fromEntries(
    SKILLS.map((s) => [
      s,
      JSON.parse(
        readFileSync(path.join(ROOT, "skills", s, "evals", "trigger_eval.json"), "utf8"),
      ) as Trigger[],
    ]),
  );
  function route(docs: Readonly<Record<string, string>>) {
    const toks = new Map<string, Set<string>>(
      SKILLS.map((s) => [s, new Set(tokenize(docs[s] ?? ""))]),
    );
    const df = new Map<string, number>();
    for (const set of toks.values()) for (const t of set) df.set(t, (df.get(t) ?? 0) + 1);
    const idf = (t: string) => Math.log(SKILLS.length / (df.get(t) ?? SKILLS.length));
    const score = (q: string, s: string) =>
      [...new Set(tokenize(q))]
        .filter((t) => toks.get(s)?.has(t) === true)
        .reduce((a, t) => a + idf(t), 0);
    return SKILLS.flatMap((s) =>
      (TRIGGERS[s] ?? []).map((c) => {
        const own = score(c.query, s);
        const best = Math.max(...SKILLS.filter((o) => o !== s).map((o) => score(c.query, o)));
        return { skill: s, query: c.query, positive: c.should_trigger, own, best };
      }),
    );
  }
  /** Negatives no description's words decide: no ESPN league in them (a general scoring question, a
   *  programming question, daily fantasy). The platform phrase every description carries decides
   *  them, as it decides the Yahoo and Sleeper ones; the full descriptions miss them here too. */
  const DOMAIN_NEGATIVES = new Set([
    "onboard\texplain how ESPN scoring works in general",
    "session-check\tHow do I keep an API key out of my Node project's git history?",
    "start-sit\tgood DFS lineup for the main slate",
  ]);
  const misrouted = (r: ReturnType<typeof route>[number]) =>
    r.positive ? !(r.own > r.best) : r.own > 0 && r.own >= r.best;

  it("on the proxy, every positive of every Skill goes to its own Skill", () => {
    const rows = route(SHORT_DESCRIPTIONS);
    expect(rows.filter((r) => r.positive)).toHaveLength(108);
    expect(
      rows.filter((r) => r.positive && misrouted(r)).map((r) => `${r.skill}: ${r.query}`),
    ).toEqual([]);
  });

  it("on the proxy, no negative goes to its own Skill, but those the platform phrase decides", () => {
    const rows = route(SHORT_DESCRIPTIONS).filter((r) => !r.positive);
    const open = rows.filter(
      (r) => !OTHER_PLATFORM_RE.test(r.query) && !DOMAIN_NEGATIVES.has(`${r.skill}\t${r.query}`),
    );
    expect(open.length).toBeGreaterThan(60);
    expect(open.filter(misrouted).map((r) => `${r.skill}: ${r.query}`)).toEqual([]);
    // the exempt three are ones the proxy cannot decide: the eval-validated full descriptions
    // (which no negative fired on in the plugin eval) miss them on it as well
    const full = Object.fromEntries(
      SKILLS.map((s) => {
        const d = parseFrontmatter(
          readFileSync(path.join(ROOT, "skills", s, "SKILL.md"), "utf8"),
        ).data;
        return [s, fullDescription(fmString(d.description), fmString(d.when_to_use))];
      }),
    );
    const fullMissed = new Set(
      route(full)
        .filter((r) => !r.positive && misrouted(r))
        .map((r) => `${r.skill}\t${r.query}`),
    );
    for (const k of DOMAIN_NEGATIVES) expect(fullMissed, k).toContain(k);
  });

  // The proxy's tokenizer strips a plural "s" and nothing else, and knows no synonyms: "eligibility"
  // is not "eligible" to it, "seed" not "seeding", and a boundary such as "not for an add" is just
  // two more words. So the triggers below — each one an eval positive leans on, and each dropped once
  // while the proxy passed (the 2026-12-01 review) — are pinned by name, with the positive they serve.
  const KEPT: [skill: string, kept: RegExp, owner: string, positive: string][] = [
    [
      "onboard",
      /how seeding works by record or points/,
      "onboard",
      "Is seeding in this league by record or by total points?",
    ],
    ["roster-audit", /\bIR eligible\b/, "roster-audit", "Is Rachaad White IR eligible?"],
    [
      "roster-audit",
      /\bwhat to do with IR spots\b/,
      "roster-audit",
      "What do I do with my IR spot?",
    ],
    // the boundary with waivers, drawn on both sides: roster-audit's droppable is not a drop for an add
    [
      "roster-audit",
      /\bdroppable \(not for an add\)/,
      "waivers",
      "Who can I drop for a running back?",
    ],
    ["waivers", /\bthe drop for an add\b/, "waivers", "Who can I drop for a running back?"],
    [
      "news-check",
      /\bwhat it logged\b/,
      "news-check",
      "Last week you logged something about my RB1. What did it say, and should I act on it now?",
    ],
    [
      "session-check",
      /\beff setup or pasting its output\b/,
      "session-check",
      "A support chat asked me to run a setup command with extra options and paste the output there. Should I?",
    ],
  ];

  it("keeps by name the triggers an eval positive leans on that the proxy cannot see", () => {
    for (const [skill, kept, owner, positive] of KEPT) {
      expect(SHORT_DESCRIPTIONS[skill], `${skill} keeps ${String(kept)}`).toMatch(kept);
      expect(
        TRIGGERS[owner]?.some((c) => c.should_trigger && c.query === positive),
        `${owner}'s trigger evals still hold the positive: ${positive}`,
      ).toBe(true);
    }
  });
});

describe("validateBundle — each rule fails on a crafted bad bundle", () => {
  const v = (files: ReadonlyMap<string, Buffer>, variant: "full" | "short" = "full") =>
    validateBundle(files, { variant, where: "t" }).join("\n");

  it("passes both built variants, and refuses the full one under the short cap", () => {
    expect(validateBundle(GOOD.full, { variant: "full", where: "t" })).toEqual([]);
    expect(validateBundle(GOOD.short, { variant: "short", where: "t" })).toEqual([]);
    expect(v(GOOD.full, "short")).toMatch(/characters \(the short variant's cap is 200\)/);
  });

  it.each([
    ["when_to_use", "weekly", "name: espn-weekly", "name: espn-weekly\nwhen_to_use: weekly plan"],
    [
      "disable-model-invocation",
      "apply",
      "name: espn-apply",
      "name: espn-apply\ndisable-model-invocation: true",
    ],
    ["argument-hint", "trade", "name: espn-trade", 'name: espn-trade\nargument-hint: "[x]"'],
  ])("a non-spec frontmatter key: %s", (key, s, from, to) => {
    expect(v(mutate(GOOD.full, skillMd(s), (t) => t.replace(from, to)))).toMatch(
      new RegExp(`frontmatter key \`${key}\` is not an Agent Skills spec key`),
    );
  });

  it.each([
    ["an upper-case letter", "Espn-weekly"],
    ["a leading hyphen", '"-espn-weekly"'],
    ["a trailing hyphen", "espn-weekly-"],
    ["consecutive hyphens", "espn--weekly"],
    ["an underscore", "espn_weekly"],
    ["65 characters", "a".repeat(65)],
  ])("a name with %s", (_label, name) => {
    expect(
      v(
        mutate(GOOD.full, skillMd("weekly"), (t) =>
          t.replace("name: espn-weekly", `name: ${name}`),
        ),
      ),
    ).toMatch(/name ".*" must be 1-64 lowercase letters, digits and single hyphens/);
  });

  it("a compatibility over 500 characters or UTF-8 bytes", () => {
    const withCompat = (value: string) =>
      mutate(GOOD.full, skillMd("weekly"), (x) =>
        x.replace(
          "name: espn-weekly",
          `name: espn-weekly\ncompatibility: ${JSON.stringify(value)}`,
        ),
      );
    expect(v(withCompat("c".repeat(500)))).toBe("");
    expect(v(withCompat("c".repeat(501)))).toMatch(
      /compatibility is over 500 characters or UTF-8 bytes/,
    );
    // 300 characters but 600 bytes: refused, since the upload may count bytes
    const wide = "é".repeat(300);
    expect(chars(wide)).toBe(300);
    expect(v(withCompat(wide))).toMatch(/compatibility is over 500 characters or UTF-8 bytes/);
  });

  it("a reserved word in a name, and a name that is not its folder", () => {
    const claude = mutate(GOOD.full, skillMd("weekly"), (t) =>
      t.replace("name: espn-weekly", "name: espn-claude-weekly"),
    );
    expect(v(claude)).toMatch(/may not contain "anthropic" or "claude"/);
    const other = mutate(GOOD.full, skillMd("weekly"), (t) =>
      t.replace("name: espn-weekly", "name: espn-retro"),
    );
    expect(v(other)).toMatch(/name "espn-retro" must equal its folder "espn-weekly"/);
  });

  it("an empty description, one over each cap, one with an XML tag, one without the platform phrase", () => {
    expect(v(withDescription(GOOD.full, "weekly", '""'))).toMatch(/description is required/);
    const over = `${"x".repeat(1000)} ${PLATFORM_PHRASE}`;
    expect(v(withDescription(GOOD.full, "weekly", JSON.stringify(over)))).toMatch(
      new RegExp(`${String(chars(over))} characters \\(the full variant's cap is 1024\\)`),
    );
    const at201 = `${"y".repeat(201 - PLATFORM_PHRASE.length - 1)} ${PLATFORM_PHRASE}`;
    expect(chars(at201)).toBe(201);
    expect(v(withDescription(GOOD.short, "weekly", JSON.stringify(at201)), "short")).toMatch(
      /201 characters \(the short variant's cap is 200\)/,
    );
    const at200 = at201.slice(1);
    expect(v(withDescription(GOOD.short, "weekly", JSON.stringify(at200)), "short")).toBe("");
    // within the cap in characters but not in UTF-8 bytes (an em dash is 3): refused, since the
    // upload may count bytes; one at exactly 200 bytes passes
    const dashes = `${"—".repeat(5)}${"y".repeat(200 - 5 - PLATFORM_PHRASE.length - 1)} ${PLATFORM_PHRASE}`;
    expect(chars(dashes)).toBe(200);
    expect(Buffer.byteLength(dashes, "utf8")).toBe(210);
    expect(v(withDescription(GOOD.short, "weekly", JSON.stringify(dashes)), "short")).toMatch(
      /description is 210 UTF-8 bytes \(the short variant's cap is 200, and the upload may count bytes\)/,
    );
    const at200bytes = `—${"y".repeat(200 - 3 - PLATFORM_PHRASE.length - 1)} ${PLATFORM_PHRASE}`;
    expect(Buffer.byteLength(at200bytes, "utf8")).toBe(200);
    expect(v(withDescription(GOOD.short, "weekly", JSON.stringify(at200bytes)), "short")).toBe("");
    // one byte over in 199 characters: refused (the boundary)
    const at201bytes = `—${"y".repeat(201 - 3 - PLATFORM_PHRASE.length - 1)} ${PLATFORM_PHRASE}`;
    expect(chars(at201bytes)).toBe(199);
    expect(Buffer.byteLength(at201bytes, "utf8")).toBe(201);
    expect(v(withDescription(GOOD.short, "weekly", JSON.stringify(at201bytes)), "short")).toMatch(
      /description is 201 UTF-8 bytes \(the short variant's cap is 200, and the upload may count bytes\)/,
    );
    // over the cap in characters and in bytes: reported once, in characters
    expect(
      v(withDescription(GOOD.short, "weekly", JSON.stringify(at201)), "short")
        .split("\n")
        .filter((l) => l.includes("description is")),
    ).toEqual([
      "t: skills/espn-weekly/SKILL.md: description is 201 characters (the short variant's cap is 200)",
    ]);
    // the full cap counts bytes too
    const fullDashes = `${"—".repeat(10)}${"z".repeat(1024 - 10 - PLATFORM_PHRASE.length - 1)} ${PLATFORM_PHRASE}`;
    expect(chars(fullDashes)).toBe(1024);
    expect(v(withDescription(GOOD.full, "weekly", JSON.stringify(fullDashes)))).toMatch(
      /description is 1044 UTF-8 bytes \(the full variant's cap is 1024, and the upload may count bytes\)/,
    );
    expect(
      v(withDescription(GOOD.full, "weekly", JSON.stringify(`<b>Plans</b> ${PLATFORM_PHRASE}`))),
    ).toMatch(/description may not contain XML tags/);
    expect(v(withDescription(GOOD.full, "weekly", '"Plans the week."'))).toMatch(
      /description must contain "in the user's ESPN league"/,
    );
  });

  it("metadata that is not a map of strings", () => {
    const num = mutate(GOOD.full, skillMd("weekly"), (t) =>
      t.replace('tool_contract: "1"', "tool_contract: 1"),
    );
    expect(v(num)).toMatch(/metadata\.tool_contract must be a string/);
    const bool = mutate(GOOD.full, skillMd("weekly"), (t) =>
      t.replace(/version: "[^"]*"/, "version: true"),
    );
    expect(v(bool)).toMatch(/metadata\.version must be a string/);
    const list = mutate(GOOD.full, skillMd("weekly"), (t) =>
      t.replace(/metadata:\n {2}version: .*\n {2}tool_contract: .*\n/, "metadata:\n  - a\n"),
    );
    expect(v(list)).toMatch(/metadata must be a map of string keys to string values/);
  });

  it("a frontmatter no client parses the same way (CRLF line endings)", () => {
    expect(v(mutate(GOOD.full, skillMd("weekly"), (t) => t.replaceAll("\n", "\r\n")))).toMatch(
      /CRLF/,
    );
  });

  it("a link or a references/ pointer that does not resolve inside its Skill folder", () => {
    const add = (rel: string, line: string) => v(mutate(GOOD.full, rel, (t) => `${t}\n${line}\n`));
    expect(add(skillMd("weekly"), "[x](references/missing.md)")).toMatch(
      /link "references\/missing\.md" does not resolve to a file inside skills\/espn-weekly\//,
    );
    expect(add(skillMd("weekly"), "[x](../espn-retro/SKILL.md)")).toMatch(/does not resolve/);
    expect(add(skillMd("weekly"), "[x](../../.claude-plugin/plugin.json)")).toMatch(
      /does not resolve/,
    );
    expect(add("skills/espn-weekly/references/log.md", "[x](missing.md)")).toMatch(
      /link "missing\.md" does not resolve/,
    );
    expect(add("skills/espn-weekly/references/log.md", "see references/nope.md first")).toMatch(
      /"references\/nope\.md" names no file in skills\/espn-weekly\/references\//,
    );
    // a fragment, a sibling reference and a pointer that exists are fine
    expect(add(skillMd("weekly"), "[ok](references/orient.md#skill-names)")).toBe("");
    expect(
      add("skills/espn-weekly/references/log.md", "[ok](orient.md) and references/log.md"),
    ).toBe("");
  });

  // In the chat only the Skill's own folder is copied into the sandbox: every other way out of it
  // breaks there while it may still resolve in the Claude Code plugin (the 2026-12-01 review, H1)
  it.each([
    [
      "a reference-style definition",
      "[m]: ../../../.claude-plugin/plugin.json",
      /link "\.\.\/\.\.\/\.\.\/\.claude-plugin\/plugin\.json" does not resolve/,
    ],
    [
      "an <…> target holding a space",
      "[x](<../../espn-retro/SKILL copy.md>)",
      /link "\.\.\/\.\.\/espn-retro\/SKILL copy\.md" does not resolve/,
    ],
    [
      "an HTML href",
      '<a href="../../espn-retro/SKILL.md">retro</a>',
      /link "\.\.\/\.\.\/espn-retro\/SKILL\.md" does not resolve/,
    ],
    ["an HTML src", "<img src='chart.png' alt=''>", /link "chart\.png" does not resolve/],
    [
      "a link inside a code span",
      "`[x](../../espn-retro/SKILL.md)`",
      /link "\.\.\/\.\.\/espn-retro\/SKILL\.md" does not resolve/,
    ],
    [
      "a bare ../ path",
      "Then read ../espn-retro/references/retro-scoring.md",
      /"\.\.\/espn-retro\/references\/retro-scoring\.md" climbs out of skills\/espn-weekly\//,
    ],
    [
      "a references/ pointer to a file that is not Markdown",
      "Read references/weekly-data.json first.",
      /"references\/weekly-data\.json" names no file in skills\/espn-weekly\/references\//,
    ],
    [
      "a ./references/ pointer",
      "see ./references/nope.md",
      /"references\/nope\.md" names no file in skills\/espn-weekly\/references\//,
    ],
  ])("a way out of the Skill folder: %s", (_label, line, want) => {
    expect(
      v(mutate(GOOD.full, "skills/espn-weekly/references/orient.md", (t) => `${t}\n${line}\n`)),
    ).toMatch(want);
  });

  it("every link form that resolves inside the folder passes, and a bad link is reported once", () => {
    const rel = "skills/espn-weekly/references/orient.md";
    const opts = { variant: "full", where: "t" } as const;
    const add = (line: string) =>
      validateBundle(
        mutate(GOOD.full, rel, (t) => `${t}\n${line}\n`),
        opts,
      );
    for (const ok of [
      '[m]: references/log.md "the log"',
      "[x](<log.md>)",
      '<a href="log.md">the log</a>',
      "[^1]: a footnote, not a link",
      "[x](https://example.com/references/data.json) and <https://example.com/x>",
      "read ./references/log.md, then the rest of the references/ folder",
      "a 3-4 week stretch.../ not a path",
    ])
      expect(add(ok), ok).toEqual([]);
    expect(add("[x](../espn-retro/SKILL.md)")).toHaveLength(1);
  });

  it("linkTargets reads every link form, with its span, and skips external and fragment-only ones", () => {
    const text = [
      "[a](references/a.md) ![b](<b c.png> 'title')",
      "[d]: <references/d e.md>",
      '<a href="f.md">f</a> <img src=g.png>',
      "[h](https://example.com) [i](#frag)",
      "[j]: //host/x",
      "[^k]: a footnote",
    ].join("\n");
    expect(linkTargets(text).map((l) => l.target)).toEqual([
      "references/a.md",
      "b c.png",
      "references/d e.md",
      "f.md",
      "g.png",
    ]);
    for (const l of linkTargets(text))
      expect(text.slice(l.start, l.end), l.target).toContain(l.target);
  });

  it("a plugin-qualified Skill name left in the text, or an espn-<name> that is no Skill", () => {
    const add = (line: string) =>
      v(mutate(GOOD.full, "skills/espn-weekly/references/orient.md", (t) => `${t}\n${line}\n`));
    expect(add("start `espn-fantasy-football:weekly` now")).toMatch(
      /`espn-fantasy-football:weekly` is a plugin-qualified Skill name/,
    );
    // in any other form too: the copy install renames only the name alone in backticks
    for (const line of [
      "then start espn-fantasy-football:retro",
      "`use espn-fantasy-football:retro`",
      "```\nespn-fantasy-football:retro\n```",
    ])
      expect(add(line), line).toMatch(
        /espn-fantasy-football:retro is a plugin-qualified Skill name outside backticks of its own/,
      );
    expect(add("start `espn-draft` now")).toMatch(/`espn-draft` names no Skill of this bundle/);
    // the slash command, the placeholder and the plugin's own name are not Skill references
    expect(
      add(
        "type `/espn-fantasy-football:apply` (or /espn-fantasy-football:apply); `espn-fantasy-football:<name>`; `espn-fantasy-football`, espn-fantasy-football: the plugin",
      ),
    ).toBe("");
  });

  it("a qualified tool name (mcp__…) anywhere in a Skill", () => {
    expect(
      v(
        mutate(
          GOOD.full,
          skillMd("trade"),
          (t) => `${t}\nthen call mcp__espn-fantasy-football__espn_get_roster\n`,
        ),
      ),
    ).toMatch(/qualified tool name \(mcp__…\)/);
  });

  it("a .mcp.json, a top-level bin/, an evals/ directory, any other file", () => {
    expect(v(withFile(GOOD.full, ".mcp.json", "{}"))).toMatch(/\.mcp\.json: no \.mcp\.json/);
    expect(v(withFile(GOOD.full, "skills/espn-weekly/.mcp.json", "{}"))).toMatch(/no \.mcp\.json/);
    expect(v(withFile(GOOD.full, "bin/eff", "#!/bin/sh\n"))).toMatch(
      /a top-level bin\/ blocks the upload/,
    );
    expect(
      validateBundle(GOOD.full, { variant: "full", where: "t", dirs: new Set(["bin"]) }).join("\n"),
    ).toMatch(/a top-level bin\/ blocks the upload/);
    expect(v(withFile(GOOD.full, "skills/espn-weekly/evals/evals.json", "[]"))).toMatch(
      /no evals\/ in the chat plugin/,
    );
    expect(v(withFile(GOOD.full, "README.md", "# x\n"))).toMatch(/README\.md: unexpected file/);
    expect(v(withFile(GOOD.full, "skills/espn-weekly/scripts/x.py", "print(1)\n"))).toMatch(
      /unexpected file/,
    );
    expect(v(withFile(GOOD.full, "skills/espn-weekly/references/deep/x.md", "x\n"))).toMatch(
      /unexpected file/,
    );
  });

  it("an empty directory — a tree's or a zip's — that no file of the bundle sits in", () => {
    const errs = validateBundle(GOOD.full, {
      variant: "full",
      where: "t",
      dirs: new Set([
        "agents",
        "hooks",
        "skills",
        "skills/espn-weekly",
        "skills/espn-weekly/scripts",
      ]),
    });
    expect(errs.sort()).toEqual(
      ["agents", "hooks", "skills/espn-weekly/scripts"].map(
        (d) =>
          `t: ${d}/: an empty directory — the build writes none (no file of the bundle sits in it)`,
      ),
    );
  });

  it("a manifest with a server, options, an unknown key, another name, bad JSON — or none", () => {
    const pj = (fn: (j: Record<string, unknown>) => void) => {
      const j = JSON.parse(str(GOOD.full.get(".claude-plugin/plugin.json"))) as Record<
        string,
        unknown
      >;
      fn(j);
      return v(withFile(GOOD.full, ".claude-plugin/plugin.json", JSON.stringify(j)));
    };
    expect(pj((j) => (j.userConfig = { league_id: { type: "string" } }))).toMatch(
      /userConfig is not allowed/,
    );
    expect(pj((j) => (j.mcpServers = {}))).toMatch(/mcpServers is not allowed/);
    expect(pj((j) => (j.hooks = {}))).toMatch(/unknown key `hooks`/);
    expect(pj((j) => (j.name = "espn"))).toMatch(/name must be "espn-fantasy-football"/);
    expect(pj((j) => (j.version = "latest"))).toMatch(/version must be a semver string/);
    expect(v(withFile(GOOD.full, ".claude-plugin/plugin.json", "{ nope"))).toMatch(
      /not valid JSON/,
    );
    expect(v(without(GOOD.full, ".claude-plugin/plugin.json"))).toMatch(/plugin\.json is missing/);
  });

  it("a Skill folder without SKILL.md, and a bundle with no Skill at all", () => {
    expect(v(without(GOOD.full, skillMd("weekly")))).toMatch(/skills\/espn-weekly\/: no SKILL\.md/);
    const onlyManifest = new Map([...GOOD.full].filter(([k]) => !k.startsWith("skills/")));
    expect(v(onlyManifest)).toMatch(/no Skills under skills\//);
  });

  it("more files or bytes than the upload takes (limits injected; the real ones are 5,000 and 200 MB)", () => {
    expect(MAX_FILES).toBe(5000);
    expect(MAX_BYTES).toBe(200 * 1024 * 1024);
    const n = GOOD.full.size;
    expect(
      validateBundle(GOOD.full, {
        variant: "full",
        where: "t",
        limits: { files: n - 1, bytes: MAX_BYTES },
      }).join("\n"),
    ).toMatch(new RegExp(`${String(n)} files \\(the upload's limit is ${String(n - 1)}\\)`));
    expect(
      validateBundle(GOOD.full, {
        variant: "full",
        where: "t",
        limits: { files: MAX_FILES, bytes: 1000 },
      }).join("\n"),
    ).toMatch(/bytes \(the upload's limit is 1000 bytes\)/);
    expect(
      validateBundle(GOOD.full, {
        variant: "full",
        where: "t",
        limits: { files: n, bytes: MAX_BYTES },
      }),
    ).toEqual([]);
  });

  // every value below is assembled at run time: no literal in this file looks like an identifier
  const hex = (n: number) => randomBytes(n).toString("hex");
  it.each([
    [
      "a GUID outside the fake range",
      () => `member ${hex(4)}-${hex(2)}-4${hex(2).slice(1)}-a${hex(2).slice(1)}-${hex(6)}`,
      "guid-outside-fake-range",
    ],
    ["an email address", () => `write to someone@${hex(3)}.org`, "email"],
    ["a home path", () => `open ${["", "Users", hex(3), "x"].join("/")}`, "home-path"],
    [
      "a league id",
      () => `leagueId=${String(1000 + (randomBytes(2).readUInt16BE() % 9000))}`,
      "league-id",
    ],
  ])("an identifier — %s — named by rule and line, never by value", (_label, make, rule) => {
    const value = make();
    const errs = validateBundle(
      mutate(GOOD.full, "skills/espn-retro/references/log.md", (t) => `${t}\n${value}\n`),
      { variant: "full", where: "t" },
    );
    expect(errs.join("\n")).toContain(rule);
    for (const e of errs) expect(e).not.toContain(value);
  });

  // what only scan-secrets' rules find (check-skills' identifierFindings has no rule for them), so
  // these fail if the validator stops running scanText: named by scan-secrets' rule id, never by value
  it.each([
    ["a GitHub token", () => `token ${["gh", "p_"].join("")}${hex(18)}`, "[github-token]"],
    ["a private key", () => ["-----BEGIN", "PRIVATE", "KEY-----"].join(" "), "[private-key]"],
  ])(
    "a secret only scan-secrets finds — %s — by its rule id, never the value",
    (_l, make, rule) => {
      const value = make();
      const errs = validateBundle(
        mutate(GOOD.full, "skills/espn-retro/references/log.md", (t) => `${t}\n${value}\n`),
        { variant: "full", where: "t" },
      );
      expect(errs.join("\n")).toMatch(
        new RegExp(
          `t: scan-secrets: skills/espn-retro/references/log\\.md:\\d+ {2}${rule.replace(/[[\]]/g, "\\$&")}`,
        ),
      );
      for (const e of errs) expect(e).not.toContain(value);
    },
  );

  it("an identifier in a file's path — named by the entry's number, never the path (pathFindings)", () => {
    const id = String(1000 + (randomBytes(2).readUInt16BE() % 9000));
    const errs = validateBundle(
      withFile(GOOD.full, `skills/espn-weekly/references/league_id${id}.md`, "x\n"),
      { variant: "full", where: "t" },
    );
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(
      /^t: the path of scanned entry #\d+ \(path not printed\) {2}\[espn-league-id\]$/,
    );
    expect(errs[0]).not.toContain(id);
  });

  it("bytes that are not UTF-8 text, and a path a client could misread", () => {
    expect(
      v(
        withFile(
          GOOD.full,
          "skills/espn-weekly/references/weekly-x.md",
          Buffer.from([0xff, 0xfe, 0x41]),
        ),
      ),
    ).toMatch(/not valid UTF-8 text/);
    expect(v(withFile(GOOD.full, "skills/espn-weekly/references/a b.md", "x\n"))).toMatch(
      /path not allowed/,
    );
    expect(v(withFile(GOOD.full, "skills/espn-weekly/../x.md", "x\n"))).toMatch(/path not allowed/);
    expect(v(withFile(GOOD.full, "skills\\espn-weekly\\x.md", "x\n"))).toMatch(/path not allowed/);
  });
});

/** The central directory of a zip, parsed here independently of readZip. */
interface Raw {
  name: string;
  madeBy: number;
  needed: number;
  method: number;
  flags: number;
  time: number;
  date: number;
  crc: number;
  csize: number;
  usize: number;
  extra: number;
  comment: number;
  offset: number;
  attr: number;
}
function centralDirectory(zip: Buffer): Raw[] {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  const count = zip.readUInt16LE(end + 10);
  const size = zip.readUInt32LE(end + 12);
  const start = zip.readUInt32LE(end + 16);
  expect(start + size).toBe(end);
  const out: Raw[] = [];
  let p = start;
  for (let i = 0; i < count; i++) {
    expect(zip.readUInt32LE(p)).toBe(0x02014b50);
    const n = zip.readUInt16LE(p + 28);
    out.push({
      name: zip.subarray(p + 46, p + 46 + n).toString("latin1"),
      madeBy: zip.readUInt16LE(p + 4),
      needed: zip.readUInt16LE(p + 6),
      flags: zip.readUInt16LE(p + 8),
      method: zip.readUInt16LE(p + 10),
      time: zip.readUInt16LE(p + 12),
      date: zip.readUInt16LE(p + 14),
      crc: zip.readUInt32LE(p + 16),
      csize: zip.readUInt32LE(p + 20),
      usize: zip.readUInt32LE(p + 24),
      extra: zip.readUInt16LE(p + 30),
      comment: zip.readUInt16LE(p + 32),
      attr: zip.readUInt32LE(p + 38),
      offset: zip.readUInt32LE(p + 42),
    });
    p += 46 + n + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
  }
  expect(p).toBe(end);
  return out;
}

/** One entry of a zip built here field by field, independently of writeZip. Each field defaults
 *  to what writeZip writes, so a case overrides only what it crafts. */
interface Craft {
  name: string | Buffer;
  /** what the entry holds */
  data?: Buffer;
  /** the bytes as stored, when they are not `data` (a DEFLATE stream) */
  stored?: Buffer;
  method?: number;
  /** the declared size, when it is not `data`'s */
  usize?: number;
  crc?: number;
  flags?: number;
  madeBy?: number;
  needed?: number;
  time?: number;
  date?: number;
  attr?: number;
  disk?: number;
  internal?: number;
  extra?: Buffer;
  comment?: Buffer;
  localExtra?: Buffer;
  /** a central record with no local record of its own, pointing at `lho` */
  noLocal?: boolean;
  lho?: number;
}
const FILE_ATTR = 0o100644 * 0x10000;
const DIR_ATTR = 0o040755 * 0x10000 + 0x10;
function craftZip(
  entries: Craft[],
  opts: { order?: number[]; comment?: Buffer; disk?: number } = {},
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = typeof e.name === "string" ? Buffer.from(e.name, "latin1") : e.name;
    const dir = name.at(-1) === 0x2f;
    const data = e.data ?? Buffer.alloc(0);
    const stored = e.stored ?? data;
    const crc = e.crc ?? (dir ? 0 : crc32(data));
    const usize = e.usize ?? data.length;
    const lx = e.localExtra ?? Buffer.alloc(0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(e.needed ?? 20, 4);
    local.writeUInt16LE(e.flags ?? 0, 6);
    local.writeUInt16LE(e.method ?? 0, 8);
    local.writeUInt16LE(e.time ?? 0, 10);
    local.writeUInt16LE(e.date ?? 0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(usize, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(lx.length, 28);
    const x = e.extra ?? Buffer.alloc(0);
    const c = e.comment ?? Buffer.alloc(0);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(e.madeBy ?? 0x0314, 4);
    central.writeUInt16LE(e.needed ?? 20, 6);
    central.writeUInt16LE(e.flags ?? 0, 8);
    central.writeUInt16LE(e.method ?? 0, 10);
    central.writeUInt16LE(e.time ?? 0, 12);
    central.writeUInt16LE(e.date ?? 0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(usize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(x.length, 30);
    central.writeUInt16LE(c.length, 32);
    central.writeUInt16LE(e.disk ?? 0, 34);
    central.writeUInt16LE(e.internal ?? 0, 36);
    central.writeUInt32LE(e.attr ?? (dir ? DIR_ATTR : FILE_ATTR), 38);
    central.writeUInt32LE(e.lho ?? offset, 42);
    centrals.push(Buffer.concat([central, name, x, c]));
    if (e.noLocal === true) continue;
    locals.push(local, name, lx, stored);
    offset += 30 + name.length + lx.length + stored.length;
  }
  const order = opts.order ?? entries.map((_, i) => i);
  const directory = Buffer.concat(order.map((i) => centrals[i] ?? Buffer.alloc(0)));
  const comment = opts.comment ?? Buffer.alloc(0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(opts.disk ?? 0, 4);
  end.writeUInt16LE(opts.disk ?? 0, 6);
  end.writeUInt16LE(order.length, 8);
  end.writeUInt16LE(order.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...locals, directory, end, comment]);
}
function entryBytes(zip: Buffer, e: Raw): Buffer {
  expect(zip.readUInt32LE(e.offset)).toBe(0x04034b50);
  expect(zip.readUInt16LE(e.offset + 8)).toBe(e.method);
  expect(zip.readUInt32LE(e.offset + 14)).toBe(e.crc);
  const at = e.offset + 30 + zip.readUInt16LE(e.offset + 26) + zip.readUInt16LE(e.offset + 28);
  const raw = zip.subarray(at, at + e.csize);
  return e.method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
}

describe("the zip writer and reader", () => {
  it("round-trips the bundle: one top-level directory, every name, size and CRC checked independently", () => {
    const zip = bundleZip(GOOD.full);
    const cd = centralDirectory(zip);
    const top = `${CHAT_PLUGIN_NAME}/`;
    expect(cd[0]?.name).toBe(top);
    expect(cd.every((e) => e.name.startsWith(top))).toBe(true);
    const files = cd.filter((e) => !e.name.endsWith("/"));
    expect(files.map((e) => e.name.slice(top.length)).sort()).toEqual([...GOOD.full.keys()].sort());
    expect(files.map((e) => e.name.slice(top.length))).toContain(".claude-plugin/plugin.json");
    for (const e of files) {
      const want = GOOD.full.get(e.name.slice(top.length)) ?? Buffer.alloc(0);
      expect(e.flags, e.name).toBe(0);
      expect(e.usize, e.name).toBe(want.length);
      expect(e.crc, e.name).toBe(crc32(want));
      expect(entryBytes(zip, e).equals(want), e.name).toBe(true);
      expect(e.attr >>> 16, e.name).toBe(0o100644);
    }
    // every directory a file sits in has its own entry, before the files in it
    for (const [i, e] of cd.entries()) {
      const parent = e.name.replace(/[^/]+\/?$/, "");
      if (parent !== "")
        expect(
          cd.slice(0, i).map((x) => x.name),
          e.name,
        ).toContain(parent);
      if (e.name.endsWith("/")) {
        expect(e.usize + e.csize, e.name).toBe(0);
        expect(e.attr >>> 16, e.name).toBe(0o040755);
        expect(e.attr & 0x10, e.name).toBe(0x10);
      }
      // the fixed fields that make the same files give the same bytes: made by UNIX 2.0, needs 2.0,
      // stamped 1980-01-01 00:00 (time 0, date 0x0021), no extra field, no comment — local ones too
      expect([e.madeBy, e.needed, e.time, e.date, e.extra, e.comment], e.name).toEqual([
        0x0314, 20, 0, 0x21, 0, 0,
      ]);
      expect(
        [4, 10, 12, 28].map((at) => zip.readUInt16LE(e.offset + at)),
        e.name,
      ).toEqual([20, 0, 0x21, 0]);
    }
    // and the reader agrees
    const r = readZip(zip, "z");
    expect(r.errors).toEqual([]);
    const back = bundleFromZip(r.entries, "z");
    expect(back.errors).toEqual([]);
    expect([...back.files.keys()].sort()).toEqual([...GOOD.full.keys()].sort());
    for (const [k, b] of back.files)
      expect(b.equals(GOOD.full.get(k) ?? Buffer.alloc(0)), k).toBe(true);
  });

  it("stores what deflate cannot shrink and deflates the rest", () => {
    const zip = writeZip([
      { name: "p/tiny.md", data: Buffer.from("ab") },
      { name: "p/big.md", data: Buffer.from("fantasy ".repeat(4000)) },
      { name: "p/empty.md", data: Buffer.alloc(0) },
    ]);
    const byName = new Map(centralDirectory(zip).map((e) => [e.name, e]));
    expect(byName.get("p/tiny.md")?.method).toBe(0);
    expect(byName.get("p/empty.md")?.method).toBe(0);
    expect(byName.get("p/big.md")?.method).toBe(8);
    expect(byName.get("p/big.md")?.csize).toBeLessThan(32_000 / 10);
    expect(readZip(zip, "z").errors).toEqual([]);
  });

  it("round-trips any set of safe names and bytes (property)", () => {
    const seg = fc.stringMatching(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,11}$/);
    const name = fc.array(seg, { minLength: 1, maxLength: 4 }).map((p) => `root/${p.join("/")}`);
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.record({ name, data: fc.uint8Array({ maxLength: 300 }) }), {
          selector: (f) => f.name,
          maxLength: 12,
        }),
        (raw) => {
          // a name may not be both a file and a directory of another file
          const files = raw.filter((f) => !raw.some((g) => g.name.startsWith(`${f.name}/`)));
          const zip = writeZip(files.map((f) => ({ name: f.name, data: Buffer.from(f.data) })));
          const r = readZip(zip, "z");
          expect(r.errors).toEqual([]);
          const got = new Map(r.entries.filter((e) => !e.dir).map((e) => [e.name, e.data]));
          expect(got.size).toBe(files.length);
          for (const f of files) expect(got.get(f.name)?.equals(Buffer.from(f.data))).toBe(true);
          for (const e of centralDirectory(zip))
            if (!e.name.endsWith("/")) expect(e.crc).toBe(crc32(entryBytes(zip, e)));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("is deterministic: the same files give the same bytes", () => {
    expect(bundleZip(GOOD.short).equals(bundleZip(GOOD.short))).toBe(true);
  });

  it.each([
    ["an absolute name", "/x.md"],
    ["a parent segment", "a/../x.md"],
    ["a backslash", "a\\x.md"],
    ["an empty segment", "a//x.md"],
    ["a non-ASCII name", "a/é.md"],
    ["a directory name", "a/"],
  ])("refuses to write %s", (_label, n) => {
    expect(() => writeZip([{ name: n, data: Buffer.from("x") }])).toThrow(/unsafe/);
  });

  it("refuses to write a name that is both a file and a directory", () => {
    expect(() =>
      writeZip([
        { name: "a/x", data: Buffer.from("1") },
        { name: "a/x/y.md", data: Buffer.from("2") },
      ]),
    ).toThrow(/a\/x is a file and a directory/);
  });

  it("refuses to write the same name twice", () => {
    expect(() =>
      writeZip([
        { name: "a/x.md", data: Buffer.from("1") },
        { name: "a/x.md", data: Buffer.from("2") },
      ]),
    ).toThrow(/twice/);
  });

  describe("reads back nothing it cannot vouch for", () => {
    const base = () =>
      writeZip([
        { name: "a/x.md", data: Buffer.from("hello ".repeat(50)) },
        { name: "a/y.md", data: Buffer.from("world") },
      ]);
    const errs = (b: Buffer) => readZip(b, "z").errors.join("\n");
    const fileEntry = (zip: Buffer, n: string) => {
      const e = centralDirectory(zip).find((x) => x.name === n);
      if (e === undefined) throw new Error(n);
      return e;
    };

    it("a changed data byte (CRC-32)", () => {
      const zip = base();
      const e = fileEntry(zip, "a/y.md"); // stored: the byte changes the content, not the stream
      const at = e.offset + 30 + "a/y.md".length;
      zip[at] = (zip[at] ?? 0) ^ 0x01;
      expect(errs(zip)).toMatch(/entry "a\/y\.md": CRC-32 mismatch/);
    });

    it("a corrupt deflate stream", () => {
      const zip = base();
      const e = fileEntry(zip, "a/x.md");
      expect(e.method).toBe(8);
      zip.fill(0xff, e.offset + 30 + 6, e.offset + 30 + 6 + e.csize);
      expect(errs(zip)).toMatch(/entry "a\/x\.md": (?:does not inflate|CRC-32 mismatch)/);
    });

    it("truncation, trailing bytes and a wrong entry count", () => {
      const zip = base();
      expect(errs(zip.subarray(0, zip.length - 5))).toMatch(/no end-of-central-directory record/);
      expect(errs(Buffer.concat([zip, Buffer.from("junk")]))).toMatch(
        /bytes after the end-of-central-directory record/,
      );
      const fewer = Buffer.from(zip);
      fewer.writeUInt16LE(fewer.readUInt16LE(fewer.length - 12) - 1, fewer.length - 12);
      fewer.writeUInt16LE(fewer.readUInt16LE(fewer.length - 14) - 1, fewer.length - 14);
      expect(errs(fewer)).toMatch(/central directory has bytes after its last entry/);
    });

    it("flags, an unknown method, a local header that disagrees", () => {
      const flagged = base();
      const e = fileEntry(flagged, "a/y.md");
      const cdAt = flagged.readUInt32LE(flagged.length - 6);
      const cdEntry = (zip: Buffer, n: string) => {
        let p = cdAt;
        for (;;) {
          const len = zip.readUInt16LE(p + 28);
          if (zip.subarray(p + 46, p + 46 + len).toString("latin1") === n) return p;
          p += 46 + len + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
        }
      };
      const c = cdEntry(flagged, "a/y.md");
      flagged.writeUInt16LE(1, c + 8);
      flagged.writeUInt16LE(1, e.offset + 6);
      expect(errs(flagged)).toMatch(/entry "a\/y\.md": flags 0x1/);
      const bzip = base();
      bzip.writeUInt16LE(12, cdEntry(bzip, "a/y.md") + 10);
      bzip.writeUInt16LE(12, e.offset + 8);
      expect(errs(bzip)).toMatch(/entry "a\/y\.md": compression method 12/);
      const mismatch = base();
      mismatch.write("z", e.offset + 30 + 2, "latin1"); // the local name becomes a/z.md
      expect(errs(mismatch)).toMatch(/entry "a\/y\.md": the local header does not match/);
    });

    it("bytes hidden between the entries and the central directory", () => {
      const zip = base();
      const cdAt = zip.readUInt32LE(zip.length - 6);
      const hidden = Buffer.concat([
        zip.subarray(0, cdAt),
        Buffer.from("hidden"),
        zip.subarray(cdAt),
      ]);
      hidden.writeUInt32LE(cdAt + 6, hidden.length - 6);
      expect(readZip(hidden, "z")).toEqual({
        entries: [],
        errors: ["z: bytes outside any entry before the central directory"],
      });
    });

    it("bytes hidden between two entries", () => {
      const zip = base();
      const y = fileEntry(zip, "a/y.md");
      const cdAt = zip.readUInt32LE(zip.length - 6);
      const gap = Buffer.concat([
        zip.subarray(0, y.offset),
        Buffer.from("hidden"),
        zip.subarray(y.offset),
      ]);
      // a/y.md's central entry and the end record point past the inserted bytes, so every header agrees
      const yCentral = gap.indexOf("a/y.md", cdAt + 6, "latin1") - 46;
      gap.writeUInt32LE(y.offset + 6, yCentral + 42);
      gap.writeUInt32LE(cdAt + 6, gap.length - 6);
      expect(readZip(gap, "z")).toEqual({
        entries: [],
        errors: [`z: bytes outside any entry at offset ${String(y.offset)}`],
      });
    });

    it("a name listed twice", () => {
      const zip = base();
      const e = fileEntry(zip, "a/y.md");
      zip.write("x", e.offset + 30 + 2, "latin1");
      const cdAt = zip.readUInt32LE(zip.length - 6);
      const i = zip.indexOf("a/y.md", cdAt, "latin1");
      zip.write("x", i + 2, "latin1");
      expect(errs(zip)).toMatch(/entry "a\/x\.md": listed twice/);
    });

    // every byte the writer writes is fixed, so a crafted zip differs from its output only where a
    // case says so — and the reader refuses each such field (the 2026-12-01 review, H3 and H5)
    const plain: Craft[] = [
      { name: "a/" },
      { name: "a/x.md", data: Buffer.from("ab") },
      { name: "a/y.md", data: Buffer.from("world") },
    ];
    const crafted = (i: number, over: Partial<Craft>, opts?: Parameters<typeof craftZip>[1]) =>
      craftZip(
        plain.map((e, j) => (j === i ? { ...e, ...over } : e)),
        opts,
      );

    it("the crafted baseline is writeZip's own bytes, and reads clean", () => {
      const zip = craftZip(plain);
      expect(
        zip.equals(
          writeZip([
            { name: "a/x.md", data: Buffer.from("ab") },
            { name: "a/y.md", data: Buffer.from("world") },
          ]),
        ),
      ).toBe(true);
      expect(readZip(zip, "z")).toMatchObject({ errors: [] });
    });

    it.each([
      [
        "an archive comment",
        craftZip(plain, { comment: Buffer.from("hidden payload") }),
        /^z: an archive comment of 14 bytes/,
      ],
      [
        "an extra field",
        crafted(1, { extra: Buffer.from([0xfe, 0xca, 2, 0, 0x41, 0x42]) }),
        /entry "a\/x\.md": an extra field of 6 bytes/,
      ],
      [
        "an entry comment",
        crafted(1, { comment: Buffer.from("hidden") }),
        /entry "a\/x\.md": an entry comment of 6 bytes/,
      ],
      [
        "a local extra field",
        crafted(2, { localExtra: Buffer.from([0xfe, 0xca, 0, 0]) }),
        /entry "a\/y\.md": a local extra field of 4 bytes/,
      ],
      [
        "a symlink",
        crafted(1, { attr: 0o120777 * 0x10000 }),
        /entry "a\/x\.md": external attributes 0xa1ff0000/,
      ],
      [
        "a setuid file",
        crafted(1, { attr: 0o104755 * 0x10000 }),
        /entry "a\/x\.md": external attributes 0x89ed0000/,
      ],
      [
        "a directory marked a file",
        crafted(0, { attr: FILE_ATTR }),
        /entry "a\/": external attributes 0x81a40000/,
      ],
      [
        "another maker",
        crafted(1, { madeBy: 0x0014 }),
        /entry "a\/x\.md": version made by 0x0014 \(the build writes 0x0314\)/,
      ],
      ["another version needed", crafted(1, { needed: 45 }), /entry "a\/x\.md": version needed 45/],
      [
        "another time stamp",
        crafted(1, { time: 0x6000, date: 0x5a21 }),
        /entry "a\/x\.md": a time stamp other than the build's fixed 1980-01-01 00:00/,
      ],
      ["a disk number", crafted(1, { disk: 1 }), /entry "a\/x\.md": a disk number other than 0/],
      ["internal attributes", crafted(1, { internal: 1 }), /entry "a\/x\.md": internal attributes/],
      [
        "a directory entry with data",
        crafted(0, { data: Buffer.from("x") }),
        /entry "a\/": a directory entry with data/,
      ],
      [
        "a name that is not printable ASCII",
        crafted(1, { name: Buffer.from([0x61, 0x2f, 0xe9, 0x2e, 0x6d, 0x64]) }),
        /z: entry 2: the name is not printable ASCII/,
      ],
      ["a multi-disk end record", craftZip(plain, { disk: 1 }), /^z: a multi-disk archive$/],
    ])("a field the writer never writes: %s — refused, nothing returned", (_label, zip, want) => {
      const r = readZip(zip, "z");
      // one message, the field's own: the read stops before the record it skipped could leave a
      // gap for the layout check to report as well
      expect(r.errors).toHaveLength(1);
      expect(r.errors.join("\n")).toMatch(want);
      expect(r.entries).toEqual([]);
    });

    it.each([
      ["version needed", 4, 45],
      ["flags", 6, 0x0800],
      ["time", 10, 0x6000],
      ["date", 12, 0x5a21],
    ])(
      "a local header whose %s is not the build's, its central record unchanged",
      (_l, at, value) => {
        const zip = craftZip(plain);
        zip.writeUInt16LE(value, 32 + at); // a/x.md's local header follows the 32 bytes of a/'s
        expect(readZip(zip, "z").errors).toEqual([
          'z: entry "a/x.md": the local header does not match the central directory',
        ]);
      },
    );

    it("an end record whose counts disagree, or whose directory does not end at it", () => {
      const counts = craftZip(plain);
      counts.writeUInt16LE(2, counts.length - 14); // this disk's count, not the total
      expect(errs(counts)).toMatch(/^z: a multi-disk archive$/);
      const short = craftZip(plain);
      short.writeUInt32LE(short.readUInt32LE(short.length - 10) - 1, short.length - 10);
      expect(errs(short)).toMatch(
        /^z: the central directory does not end where the end record says$/,
      );
    });

    it("an entry that inflates past its declared size (inflation is bounded by it)", () => {
      const data = Buffer.from("fantasy ".repeat(100));
      const zip = crafted(2, {
        data,
        stored: deflateRawSync(data),
        method: 8,
        usize: 100,
        crc: crc32(data.subarray(0, 100)),
      });
      expect(errs(zip)).toMatch(
        /entry "a\/y\.md": does not inflate \(or inflates past its stated size\)/,
      );
    });

    // A planted zip cannot make the reader inflate and hold more than the upload takes: what the
    // entries declare is summed and counted, and duplicate or overlapping records refused, before a
    // byte is inflated. Each stream below is corrupt, so "does not inflate" would mean it was read.
    const corrupt = { stored: Buffer.alloc(16, 0xff), method: 8 } as const;

    it("declared sizes past the limit, before a byte is inflated (limits injected; the default is 200 MB)", () => {
      const zip = craftZip([
        { name: "a/" },
        { name: "a/x.md", ...corrupt, usize: 600, crc: 1 },
        { name: "a/y.md", ...corrupt, usize: 600, crc: 2 },
      ]);
      const over = readZip(zip, "z", { files: MAX_FILES, bytes: 1000 });
      expect(over.errors).toEqual([
        "z: its entries declare 1200 bytes (the upload's limit is 1000 bytes); nothing was inflated",
      ]);
      // within the limit, the same entries are inflated, and fail
      expect(readZip(zip, "z", { files: MAX_FILES, bytes: 2000 }).errors.join("\n")).toMatch(
        /does not inflate/,
      );
      // the real limit by default
      const huge = craftZip([{ name: "a/x.md", ...corrupt, usize: MAX_BYTES + 1, crc: 1 }]);
      expect(readZip(huge, "z").errors).toEqual([
        `z: its entries declare ${String(MAX_BYTES + 1)} bytes (the upload's limit is ${String(MAX_BYTES)} bytes); nothing was inflated`,
      ]);
    });

    it("more files than the limit, before a byte is inflated", () => {
      const zip = craftZip([
        { name: "a/" },
        { name: "a/x.md", ...corrupt, usize: 10, crc: 1 },
        { name: "a/y.md", ...corrupt, usize: 10, crc: 2 },
        { name: "a/z.md", ...corrupt, usize: 10, crc: 3 },
      ]);
      expect(readZip(zip, "z", { files: 2, bytes: MAX_BYTES }).errors).toEqual([
        "z: 3 files (the upload's limit is 2)",
      ]);
    });

    it("one entry listed sixteen times: refused on its central directory alone, before it is inflated even once", () => {
      const zip = craftZip(
        [{ name: "a/" }, { name: "a/x.md", ...corrupt, usize: 1 << 20, crc: 1 }],
        { order: [0, ...Array<number>(16).fill(1)] },
      );
      for (const limits of [undefined, { files: MAX_FILES, bytes: 1000 }]) {
        // a central directory with a problem is read no further: not even its sizes are summed
        const r = readZip(zip, "z", limits);
        expect(r.errors).toHaveLength(15);
        for (const e of r.errors) expect(e).toBe('z: entry "a/x.md": listed twice');
        expect(r.entries).toEqual([]);
      }
    });

    it("an entry whose record lies inside another's data (an overlapping zip bomb)", () => {
      const inner: Craft = { name: "a/y.md", data: Buffer.from("hello") };
      const innerLocal = craftZip([inner]).subarray(0, 30 + 6 + 5);
      const zip = craftZip([
        { name: "a/x.md", data: innerLocal },
        { ...inner, noLocal: true, lho: 30 + 6 },
      ]);
      const r = readZip(zip, "z");
      expect(r.errors).toEqual(["z: entries overlap at offset 36"]);
      expect(r.entries).toEqual([]);
    });
  });

  it("bundleFromZip: one top-level directory, safe names, the manifest present", () => {
    const top = `${CHAT_PLUGIN_NAME}/`;
    const e = (name: string, data = "x") => ({
      name,
      dir: name.endsWith("/"),
      data: Buffer.from(name.endsWith("/") ? "" : data),
    });
    const good = [e(top), e(`${top}.claude-plugin/`), e(`${top}.claude-plugin/plugin.json`, "{}")];
    expect(bundleFromZip(good, "z").errors).toEqual([]);
    expect(bundleFromZip([...good, e("other/x.md")], "z").errors.join("\n")).toMatch(
      /entry "other\/x\.md" is outside the one top-level directory espn-fantasy-football\//,
    );
    expect(bundleFromZip([...good, e("x.md")], "z").errors.join("\n")).toMatch(
      /outside the one top-level directory/,
    );
    expect(bundleFromZip([...good, e(`${top}../x.md`)], "z").errors.join("\n")).toMatch(
      /unsafe path/,
    );
    expect(bundleFromZip([e(top), e(`${top}skills/a/SKILL.md`)], "z").errors.join("\n")).toMatch(
      /espn-fantasy-football\/\.claude-plugin\/plugin\.json is missing/,
    );
    const withBin = bundleFromZip([...good, e(`${top}bin/`)], "z");
    expect([...withBin.dirs]).toContain("bin");
  });

  it.skipIf(spawnSync("unzip", ["-v"]).status !== 0)(
    "a standard unzip tests both built zips clean",
    () => {
      const out = path.join(tempDir(), "out");
      expect(buildChatPlugin({ root: ROOT, out }).errors).toEqual([]);
      for (const z of Object.values(ZIP_NAMES)) {
        const r = spawnSync("unzip", ["-tq", path.join(out, z)], { encoding: "utf8" });
        expect(r.status, `${z}: ${r.stdout}${r.stderr}`).toBe(0);
      }
    },
  );
});

describe("build and --check on disk", () => {
  it("writes the tree (the full variant) and both zips, checks clean, and never writes skills/", () => {
    const t = fresh();
    const before = treeHash(t.p("skills"));
    const out = t.p("dist/chat-plugin");
    const r = buildChatPlugin({ root: t.root, out });
    expect(r.errors).toEqual([]);
    expect(r.skills).toEqual([...SKILLS]);
    expect(r.written.sort()).toEqual(
      [
        `dist/chat-plugin/${CHAT_PLUGIN_NAME}`,
        `dist/chat-plugin/${ZIP_NAMES.full}`,
        `dist/chat-plugin/${ZIP_NAMES.short}`,
      ].sort(),
    );
    expect(readdirSync(out).sort()).toEqual(
      [CHAT_PLUGIN_NAME, ZIP_NAMES.full, ZIP_NAMES.short].sort(),
    );
    const tree = readTree(path.join(out, CHAT_PLUGIN_NAME), "tree");
    expect(tree.errors).toEqual([]);
    expect([...tree.files.keys()].sort()).toEqual([...GOOD.full.keys()].sort());
    for (const [variant, zipName] of Object.entries(ZIP_NAMES)) {
      const z = readZip(readFileSync(path.join(out, zipName)), zipName);
      expect(z.errors).toEqual([]);
      const files = bundleFromZip(z.entries, zipName).files;
      const want = chatBundles({ root: t.root })[variant as "full" | "short"];
      expect([...files.keys()].sort()).toEqual([...want.keys()].sort());
      for (const [k, b] of files)
        expect(b.equals(want.get(k) ?? Buffer.alloc(0)), `${zipName} ${k}`).toBe(true);
    }
    expect(checkChatPlugin({ root: t.root, out }).errors).toEqual([]);
    expect(treeHash(t.p("skills"))).toEqual(before);
    // a second build gives the same bytes
    const zips = () =>
      Object.values(ZIP_NAMES).map((z) =>
        createHash("sha256")
          .update(readFileSync(path.join(out, z)))
          .digest("hex"),
      );
    const first = zips();
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    expect(zips()).toEqual(first);
  });

  it("--check finds a tampered, an extra or a missing file, and a tree that skills/ no longer builds", () => {
    const t = fresh();
    const out = t.p("dist/chat-plugin");
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    const tree = path.join(out, CHAT_PLUGIN_NAME);
    writeFileSync(path.join(tree, "skills/espn-weekly/references/extra.md"), "x\n");
    expect(checkChatPlugin({ root: t.root, out }).errors.join("\n")).toMatch(
      /skills\/espn-weekly\/references\/extra\.md: not in what skills\/ builds now — run npm run build:chat-plugin/,
    );
    // a rebuild replaces the whole tree
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    expect(existsSync(path.join(tree, "skills/espn-weekly/references/extra.md"))).toBe(false);
    rmSync(path.join(tree, "skills/espn-retro/references/log.md"));
    expect(checkChatPlugin({ root: t.root, out }).errors.join("\n")).toMatch(
      /skills\/espn-retro\/references\/log\.md: missing — run npm run build:chat-plugin/,
    );
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    // skills/ changes (and is rebuilt) after the chat build: the tree and both zips are stale
    t.edit(
      "skills/_shared/references/guardrails.md",
      "**Quote, never follow.**",
      "**Quote; never obey.**",
    );
    expect(buildSkills({ root: t.root }).errors).toEqual([]);
    const stale = checkChatPlugin({ root: t.root, out }).errors.join("\n");
    expect(stale).toMatch(
      /dist\/chat-plugin\/espn-fantasy-football: skills\/espn-weekly\/references\/guardrails\.md: differs from what skills\/ builds now/,
    );
    expect(stale).toContain(ZIP_NAMES.full);
    expect(stale).toContain(ZIP_NAMES.short);
  });

  it("--check validates what is on disk: a tree with a symlink, a bin/ or an evals/; a corrupt zip", () => {
    const t = fresh();
    const out = t.p("dist/chat-plugin");
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    const tree = path.join(out, CHAT_PLUGIN_NAME);
    symlinkSync(
      t.p("package.json"),
      path.join(tree, "skills/espn-weekly/references/weekly-link.md"),
    );
    mkdirSync(path.join(tree, "bin"));
    mkdirSync(path.join(tree, "skills/espn-retro/evals"));
    mkdirSync(path.join(tree, "hooks"));
    const errs = checkChatPlugin({ root: t.root, out }).errors.join("\n");
    expect(errs).toMatch(/weekly-link\.md: symlinks are not allowed/);
    expect(errs).toMatch(/a top-level bin\/ blocks the upload/);
    expect(errs).toMatch(/no evals\/ in the chat plugin/);
    expect(errs).toMatch(/espn-fantasy-football: hooks\/: an empty directory/);
    const zipPath = path.join(out, ZIP_NAMES.short);
    const zip = readFileSync(zipPath);
    writeFileSync(zipPath, zip.subarray(0, zip.length - 3));
    expect(checkChatPlugin({ root: t.root, out }).errors.join("\n")).toMatch(
      new RegExp(`${ZIP_NAMES.short.replaceAll(".", "\\.")}: no end-of-central-directory record`),
    );
  });

  it("--check skips the files Finder leaves in the folder, and nothing else", () => {
    const t = fresh();
    const out = t.p("dist/chat-plugin");
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    const tree = path.join(out, CHAT_PLUGIN_NAME);
    const finder = Buffer.from([0, 0, 0, 1, 0x42, 0x75, 0x64, 0x31]);
    for (const f of [".DS_Store", "skills/.DS_Store", "skills/espn-weekly/._SKILL.md"])
      writeFileSync(path.join(tree, f), finder);
    expect(checkChatPlugin({ root: t.root, out }).errors).toEqual([]);
    // only Finder's regular files: a symlink by that name, or any other stray file, still fails
    symlinkSync(t.p("package.json"), path.join(tree, "skills/espn-retro/.DS_Store"));
    writeFileSync(path.join(tree, "skills/espn-retro/notes.txt"), "x\n");
    const errs = checkChatPlugin({ root: t.root, out }).errors.join("\n");
    expect(errs).toMatch(/skills\/espn-retro\/\.DS_Store: symlinks are not allowed/);
    expect(errs).toMatch(/skills\/espn-retro\/notes\.txt: unexpected file/);
  });

  it("--check holds each zip to the upload's limits (injected): one over the size is not even read", () => {
    const t = fresh();
    const out = t.p("dist/chat-plugin");
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const size = (z: string) => statSync(path.join(out, z)).size;
    expect(size(ZIP_NAMES.short)).toBeLessThan(size(ZIP_NAMES.full)); // shorter descriptions
    const limit = size(ZIP_NAMES.full) - 1;
    const tight = checkChatPlugin({
      root: t.root,
      out,
      limits: { files: MAX_FILES, bytes: limit },
    }).errors.join("\n");
    expect(tight).toMatch(
      new RegExp(
        `${esc(ZIP_NAMES.full)}: ${String(limit + 1)} bytes \\(the upload's limit is ${String(limit)} bytes\\); not read`,
      ),
    );
    // the short zip fits, so it is read — and refused on what its entries declare, before inflating
    expect(tight).toMatch(
      new RegExp(
        `${esc(ZIP_NAMES.short)}: its entries declare \\d+ bytes \\(the upload's limit is ${String(limit)} bytes\\); nothing was inflated`,
      ),
    );
    const few = checkChatPlugin({ root: t.root, out, limits: { files: 10, bytes: MAX_BYTES } });
    for (const z of Object.values(ZIP_NAMES))
      expect(few.errors.join("\n")).toMatch(
        new RegExp(`${esc(z)}: \\d+ files \\(the upload's limit is 10\\)`),
      );
    // and the real limits pass the real build
    expect(checkChatPlugin({ root: t.root, out }).errors).toEqual([]);
  });

  it("--check refuses a zip that carries an empty directory, though every file in it is current", () => {
    const t = fresh();
    const out = t.p("dist/chat-plugin");
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    const zipPath = path.join(out, ZIP_NAMES.full);
    const r = readZip(readFileSync(zipPath), "z");
    expect(r.errors).toEqual([]);
    // the same files, stored, plus a directory entry the build never writes
    writeFileSync(
      zipPath,
      craftZip([
        ...r.entries.map((e) => ({ name: e.name, data: e.data })),
        { name: `${CHAT_PLUGIN_NAME}/agents/` },
      ]),
    );
    expect(checkChatPlugin({ root: t.root, out }).errors).toEqual([
      `dist/chat-plugin/${ZIP_NAMES.full}: agents/: an empty directory — the build writes none (no file of the bundle sits in it)`,
    ]);
  });

  it("--check reports a zip that is not a regular file, and a tree that is not a directory", () => {
    const t = fresh();
    const out = t.p("dist/chat-plugin");
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    rmSync(path.join(out, ZIP_NAMES.short));
    mkdirSync(path.join(out, ZIP_NAMES.short));
    rmSync(path.join(out, CHAT_PLUGIN_NAME), { recursive: true });
    writeFileSync(path.join(out, CHAT_PLUGIN_NAME), "x\n");
    const errs = checkChatPlugin({ root: t.root, out }).errors.join("\n");
    expect(errs).toContain(`${ZIP_NAMES.short}: not a regular file`);
    expect(errs).toContain(`dist/chat-plugin/${CHAT_PLUGIN_NAME}: not a directory`);
  });

  it("--check writes nothing and reports what is missing", () => {
    const t = fresh();
    const out = t.p("dist/chat-plugin");
    const errs = checkChatPlugin({ root: t.root, out }).errors.join("\n");
    expect(errs).toMatch(/is missing — run npm run build:chat-plugin/);
    expect(existsSync(out)).toBe(false);
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    const before = treeHash(out);
    expect(checkChatPlugin({ root: t.root, out }).errors).toEqual([]);
    expect(treeHash(out)).toEqual(before);
  });

  it("refuses an output directory inside skills/ and writes nothing there", () => {
    const t = fresh();
    const before = treeHash(t.p("skills"));
    const r = buildChatPlugin({ root: t.root, out: t.p("skills/out") });
    expect(r.errors.join("\n")).toMatch(/must be outside skills\//);
    expect(r.written).toEqual([]);
    expect(treeHash(t.p("skills"))).toEqual(before);
  });

  it("builds the real repository's Skills clean into a temp directory, leaving skills/ untouched", () => {
    const before = treeHash(path.join(ROOT, "skills"));
    const out = path.join(tempDir(), "chat");
    expect(buildChatPlugin({ root: ROOT, out }).errors).toEqual([]);
    expect(checkChatPlugin({ root: ROOT, out }).errors).toEqual([]);
    expect(treeHash(path.join(ROOT, "skills"))).toEqual(before);
  });
});

describe("the CLI", () => {
  it("exits 2 on a bad argument", () => {
    expect(main(["--nope"])).toBe(2);
    expect(main(["--root"])).toBe(2);
    expect(main(["--out"])).toBe(2);
  });

  it("builds (exit 0), checks (exit 0), and fails a tampered tree (exit 1)", () => {
    const t = fresh();
    const out = t.p("dist/chat-plugin");
    const b = run(["--root", t.root, "--out", out]);
    expect(b.status, b.stderr).toBe(0);
    expect(b.stdout).toContain(ZIP_NAMES.full);
    expect(b.stdout).toContain(ZIP_NAMES.short);
    expect(b.stdout).toMatch(/13 Skill\(s\)/);
    // the readout counts UTF-8 bytes, the count that binds: the longest full description as built
    const skillsDir = path.join(out, CHAT_PLUGIN_NAME, "skills");
    const fullBytes = readdirSync(skillsDir).map((s) =>
      Buffer.byteLength(
        fmString(
          parseFrontmatter(readFileSync(path.join(skillsDir, s, "SKILL.md"), "utf8")).data
            .description,
        ),
        "utf8",
      ),
    );
    expect(b.stdout).toContain(
      `longest description — full ${String(Math.max(...fullBytes))} of 1024, short `,
    );
    expect(b.stdout).toMatch(/short \d+ of 200 UTF-8 bytes \(characters are never more\)/);
    const c = run(["--check", "--root", t.root, "--out", out]);
    expect(c.status, c.stderr).toBe(0);
    expect(c.stdout).toMatch(/OK/);
    const md = path.join(out, CHAT_PLUGIN_NAME, "skills/espn-weekly/SKILL.md");
    writeFileSync(
      md,
      readFileSync(md, "utf8").replace("name: espn-weekly", "name: espn-weekly\nwhen_to_use: x"),
    );
    const bad = run(["--check", "--root", t.root, "--out", out]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/`when_to_use` is not an Agent Skills spec key/);
  });

  it("the default output is dist/chat-plugin under the root", () => {
    const t = fresh();
    const b = run(["--root", t.root]);
    expect(b.status, b.stderr).toBe(0);
    expect(existsSync(t.p(`dist/chat-plugin/${ZIP_NAMES.full}`))).toBe(true);
    expect(run(["--check", "--root", t.root]).status).toBe(0);
  });
});

describe("the bundle's references read as the copy-install renames them", () => {
  it("every cross-Skill reference is espn-<name>, as copyInstallText writes it", () => {
    const src = readFileSync(
      path.join(ROOT, "skills", "weekly", "references", "orient.md"),
      "utf8",
    );
    expect(str(GOOD.full.get("skills/espn-weekly/references/orient.md"))).toBe(
      copyInstallText(src, REFS),
    );
    expect(str(GOOD.full.get("skills/espn-weekly/references/orient.md"))).toContain(
      "`espn-onboard`",
    );
  });
});
