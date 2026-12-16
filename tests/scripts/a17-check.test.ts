// a17-check.test.ts — scripts/dev/a17-check.mjs decides the Claude Code half of plan 10 A11b (the
// copy count: does Claude Code show the MODEL a tool result's structuredContent?) from Claude Code's
// stream-json transcript. Adversarial by default: every transcript is hand-written in the shape the
// 2.1 CLI emits (tests/scripts/fixtures/a17/transcript.ts), with the envelope built by the server's
// own buildEnvelope and a fresh nonce per run. The decisive trap is the `tool_use_result` field:
// Claude Code's internal record of the FULL tool output, which carries structuredContent whether or
// not the model sees it — a check that read it would always say "yes". Pure functions only: the
// stub-CLI end-to-end cases are in a17-check-main.test.ts. The real CLI is never run.
// Ported from sibling @8e23d47 (tests/lint/a17-check.test.ts), adapted.
import { existsSync } from "node:fs";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AUTH_RE,
  DEFAULT_TIMEOUT_S,
  EXIT,
  MAX_TURNS,
  PROMPT,
  SERVER_NAME,
  TOOL,
  analyseRun,
  buildClaudeArgs,
  buildMcpConfig,
  findAnswerTokens,
  findShownNonces,
  formatReport,
  handoffLine,
  isoDate,
  oneLine,
  parseOptions,
  parseStreamJson,
  parseVersion,
  toolResultText,
} from "../../scripts/dev/a17-check.mjs";
import { DEBUG_ECHO_TEXT, DEBUG_TOOL_NAME } from "../../src/mcp/tools/debug.js";
import { ROOT } from "../lint/helpers.js";
import { toolsetArg } from "../smoke/smoke-lib.mjs";
import {
  type Ev,
  Q,
  SESSION,
  TEXT_ONLY,
  VERSION,
  call,
  envelope,
  hex12,
  init,
  jsonl,
  record,
  result,
  run,
  say,
  toolResult,
  withStructured,
} from "./fixtures/a17/transcript.js";

describe("the check's constants track the server", () => {
  it("calls the server's fixture-only debug tool, and the server's text block holds no nonce", () => {
    expect(TOOL).toBe(DEBUG_TOOL_NAME);
    expect(Q).toBe(`mcp__${SERVER_NAME}__${DEBUG_TOOL_NAME}`);
    expect(findShownNonces(DEBUG_ECHO_TEXT)).toEqual([]);
  });

  it("the real envelope's request_id (r-<12 hex>) is never read as a nonce", () => {
    const env = envelope(hex12());
    const meta = env.meta as Record<string, unknown>;
    expect(meta.request_id).toMatch(/^r-[0-9a-f]{12}$/);
    expect(findShownNonces(meta.request_id as string)).toEqual([]);
  });
});

describe("analyseRun — the visibility verdict", () => {
  it("yes: the tool result handed to the model holds the nonce and the model repeats it", () => {
    const n = hex12();
    const a = analyseRun({ stdout: run(withStructured(n), `NONCE ${n}`, record(n)) });
    expect(a.outcome).toBe("visible");
    expect(a.exitCode).toBe(EXIT.ANSWERED);
    expect(a.visible).toBe(true);
    expect(a.shownNonces).toEqual([n]); // the nonce, not the request_id's hex
    expect(a.modelRepeated).toBe(true);
    expect(a.version).toBe(VERSION);
    expect(a.toolCalls).toBe(1);
    expect(a.notes).toEqual([]);
  });

  it("no: the nonce is only in Claude Code's internal record (tool_use_result), never in the tool result", () => {
    const n = hex12();
    const a = analyseRun({ stdout: run(TEXT_ONLY, "NO NONCE", record(n)) });
    expect(a.outcome).toBe("not-visible");
    expect(a.exitCode).toBe(EXIT.ANSWERED);
    expect(a.visible).toBe(false);
    expect(a.shownNonces).toEqual([]);
    expect(a.recordedNonces).toEqual([n]); // the record WAS there — and did not count
    expect(a.modelRepeated).toBe(false);
  });

  it("no: a 12-hex token only in the model's answer is an invented value, never a yes", () => {
    const invented = hex12();
    for (const rec of [undefined, record(hex12())]) {
      const a = analyseRun({ stdout: run(TEXT_ONLY, `NONCE ${invented}`, rec) });
      expect(a.outcome).toBe("not-visible");
      expect(a.visible).toBe(false);
      expect(a.modelTokens).toEqual([invented]);
      expect(a.notes.join(" ")).toContain("invented");
    }
  });

  it("yes from a plain-string tool result, and from a non-JSON rendering of structuredContent", () => {
    const n = hex12();
    const plain = analyseRun({ stdout: run(`${DEBUG_ECHO_TEXT}\nnonce: ${n}`, `NONCE ${n}`) });
    expect(plain.visible).toBe(true);
    const yamlish = `${DEBUG_ECHO_TEXT}\ndata:\n  nonce: ${n}\nmeta:\n  request_id: r-${hex12()}`;
    const a = analyseRun({ stdout: run([{ type: "text", text: yamlish }], `NONCE ${n}`) });
    expect(a.visible).toBe(true);
    expect(a.shownNonces).toEqual([n]);
  });

  it("a non-text block handed to the model is still read (serialised), never skipped", () => {
    const n = hex12();
    const content = [...TEXT_ONLY, { type: "resource", resource: { uri: "espn-ff://x", text: n } }];
    expect(toolResultText(content)).toContain(n);
    expect(analyseRun({ stdout: run(content, `NONCE ${n}`) }).visible).toBe(true);
  });

  it("yes when the model does not repeat it — the tool result decides — with a note", () => {
    const n = hex12();
    const a = analyseRun({ stdout: run(withStructured(n), "NO NONCE", record(n)) });
    expect(a.outcome).toBe("visible");
    expect(a.modelRepeated).toBe(false);
    expect(a.notes.join(" ")).toContain("did not repeat");
  });

  it("the model's answer is matched case-insensitively (it may upper-case what it repeats)", () => {
    const n = "abcdef012345";
    const a = analyseRun({ stdout: run(withStructured(n), `NONCE ${n.toUpperCase()}`) });
    expect(a.modelRepeated).toBe(true);
  });

  it("inconclusive (exit 7): the model repeats the real nonce the tool result never showed it", () => {
    const n = hex12();
    const a = analyseRun({ stdout: run(TEXT_ONLY, `NONCE ${n}`, record(n)) });
    expect(a.outcome).toBe("malformed");
    expect(a.exitCode).toBe(EXIT.MALFORMED);
    expect(a.visible).toBeNull();
    expect(a.detail).toContain("inconclusive");
  });

  it("inconclusive (exit 7): the tool result shows a token that is not the recorded nonce", () => {
    const shown = hex12();
    const a = analyseRun({ stdout: run(withStructured(shown), `NONCE ${shown}`, record(hex12())) });
    expect(a.outcome).toBe("malformed");
    expect(a.visible).toBeNull();
  });

  it("12-hex tokens in ANOTHER tool's result, a request_id tail, a UUID or a longer hex run do not count", () => {
    const n = hex12();
    const ours = [{ type: "text", text: `${DEBUG_ECHO_TEXT} r-${n} ${SESSION} ${n}ff x${n}` }];
    const stdout = jsonl(
      init(),
      call("toolu_09", "Bash"),
      toolResult(`token ${hex12()}`, { id: "toolu_09" }),
      call(),
      toolResult(ours),
      say("NO NONCE"),
      result("NO NONCE"),
    );
    const a = analyseRun({ stdout });
    expect(a.outcome).toBe("not-visible");
    expect(a.shownNonces).toEqual([]);
  });

  it("an API error line after the call is not the model's answer, whichever marker flags it", () => {
    const n = hex12();
    const apiError = (marker: Ev): Ev => ({
      type: "assistant",
      message: {
        role: "assistant",
        model: "claude-test-model",
        content: [{ type: "text", text: `API Error: 500 (request ${n})` }],
      },
      session_id: SESSION,
      ...marker,
    });
    for (const marker of [
      { is_api_error_message: true },
      { error: "server_error" },
      {
        message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: n }] },
      },
    ]) {
      const stdout = jsonl(
        init(),
        call(),
        toolResult(TEXT_ONLY, { record: record(n) }),
        apiError(marker),
        result("API Error: 500", { is_error: true }),
      );
      const a = analyseRun({ stdout });
      expect(a.outcome, JSON.stringify(marker)).toBe("not-visible");
      expect(a.finalAnswer).toBeNull();
      expect(a.notes.join(" ")).toContain("ended with an error after the tool call");
    }
  });

  it("a tool_result whose id matches no espn_debug_echo call is ignored", () => {
    const n = hex12();
    const stdout = jsonl(
      init(),
      call(),
      toolResult(TEXT_ONLY),
      toolResult(withStructured(n), { id: "toolu_99" }),
      result("NO NONCE"),
    );
    expect(analyseRun({ stdout }).visible).toBe(false);
  });

  it("several calls: visible if any tool result shows the nonce, with a note on the mix", () => {
    const n = hex12();
    const stdout = jsonl(
      init(),
      call("toolu_01"),
      toolResult(TEXT_ONLY, { id: "toolu_01" }),
      call("toolu_02"),
      toolResult(withStructured(n), { id: "toolu_02" }),
      result(`NONCE ${n}`),
    );
    const a = analyseRun({ stdout });
    expect(a.visible).toBe(true);
    expect(a.toolCalls).toBe(2);
    expect(a.notes.join(" ")).toContain("1 of 2");
  });

  it("property: for ANY 12-hex nonce (all-digit ones included) the verdict follows the tool result alone", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[0-9a-f]{12}$/), fc.boolean(), (n, repeat) => {
        const answer = repeat ? `NONCE ${n}` : "NO NONCE";
        const yes = analyseRun({ stdout: run(withStructured(n), answer, record(n)) });
        const no = analyseRun({ stdout: run(TEXT_ONLY, "NO NONCE", record(n)) });
        expect(yes.visible).toBe(true);
        expect(yes.shownNonces).toEqual([n]);
        expect(no.visible).toBe(false);
        const date = new Date(2026, 9, 6);
        expect(formatReport(yes, date).stdout.at(-1)).toBe(handoffLine(VERSION, true, date));
        expect(formatReport(no, date).stdout.at(-1)).toBe(handoffLine(VERSION, false, date));
      }),
      { numRuns: 200 },
    );
  });
});

describe("analyseRun — failures are classified, never a verdict", () => {
  const NOT_LOGGED_IN = "Not logged in · Please run /login";
  const authError = (text: string): Ev => ({
    type: "assistant",
    message: {
      role: "assistant",
      model: "<synthetic>",
      content: [{ type: "text", text }],
    },
    parent_tool_use_id: null,
    error: "authentication_failed",
    session_id: SESSION,
  });

  it("not logged in (exit 3) and the message names `claude auth login`", () => {
    const stdout = jsonl(
      init(),
      authError(NOT_LOGGED_IN),
      result(NOT_LOGGED_IN, { is_error: true, num_turns: 1 }),
    );
    const a = analyseRun({ stdout, exitCode: 1 });
    expect(a.outcome).toBe("auth");
    expect(a.exitCode).toBe(EXIT.AUTH);
    expect(a.visible).toBeNull();
    expect(a.detail).toContain("claude auth login");
    expect(a.detail).toContain(NOT_LOGGED_IN);
    expect(formatReport(a, new Date()).stdout).toEqual([]);
  });

  it("every 2.1 expired/revoked/invalid wording is an auth failure, from the result, stderr or a 401", () => {
    const wordings = [
      "OAuth token revoked · Please run /login",
      "Login expired · Please run /login",
      "Failed to authenticate: OAuth session expired and could not be refreshed",
      "Invalid API key · Fix external API key",
      "Invalid auth token · Fix external auth token",
      'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}',
      "OAuth token has expired. Please obtain a new token or refresh your existing token.",
    ];
    for (const w of wordings) {
      expect(AUTH_RE.test(w), w).toBe(true);
      const viaResult = analyseRun({ stdout: jsonl(init(), result(w, { is_error: true })) });
      expect(viaResult.outcome, w).toBe("auth");
      const viaStderr = analyseRun({ stdout: "", stderr: `${w}\n`, exitCode: 1 });
      expect(viaStderr.outcome, w).toBe("auth");
    }
    const status401 = analyseRun({
      stdout: jsonl(init(), result("API Error", { is_error: true, api_error_status: 401 })),
    });
    expect(status401.outcome).toBe("auth");
  });

  it("auth wording in the model's ordinary (non-error) answer is not an auth failure", () => {
    const stdout = jsonl(
      init(),
      say("You may need to run /login."),
      result("You may need to run /login."),
    );
    const a = analyseRun({ stdout });
    expect(a.outcome).toBe("no-tool-call");
  });

  it("an auth failure also names a server that did not connect", () => {
    const stdout = jsonl(
      init({ mcp_servers: [{ name: SERVER_NAME, status: "failed" }] }),
      authError(NOT_LOGGED_IN),
      result(NOT_LOGGED_IN, { is_error: true }),
    );
    const a = analyseRun({ stdout });
    expect(a.outcome).toBe("auth");
    expect(a.notes.join(" ")).toContain("did not connect");
  });

  it("the MCP server failed (exit 4): failed status, missing from the list, or no espn_debug_echo", () => {
    const cases: [Ev, string][] = [
      [init({ mcp_servers: [{ name: SERVER_NAME, status: "failed" }] }), "status: failed"],
      [
        init({ mcp_servers: [{ name: "other", status: "connected" }] }),
        "not in Claude Code's server list",
      ],
      [init({ mcp_servers: "nope" }), "not in Claude Code's server list"],
      [init({ tools: ["Bash", "mcp__effx__espn_get_status"] }), "fixture mode"],
    ];
    for (const [ev, says] of cases) {
      const a = analyseRun({
        stdout: jsonl(ev, say("I have no such tool."), result("I have no such tool.")),
      });
      expect(a.outcome, says).toBe("server-failed");
      expect(a.exitCode).toBe(EXIT.SERVER);
      expect(a.detail).toContain(says);
    }
  });

  it("the tool was never called (exit 5) — even when the model answers with a hex token", () => {
    const stdout = jsonl(init(), say(`NONCE ${hex12()}`), result(`NONCE ${hex12()}`));
    const a = analyseRun({ stdout });
    expect(a.outcome).toBe("no-tool-call");
    expect(a.exitCode).toBe(EXIT.NO_TOOL_CALL);
    expect(a.visible).toBeNull();
    expect(a.detail).toContain("never called");
  });

  it("the tool call failed or was denied (exit 5), with the reason and the denied tools", () => {
    const denied =
      "Claude requested permissions to use mcp__effx__espn_debug_echo, but you haven't granted it yet.";
    const stdout = jsonl(
      init(),
      call(),
      toolResult(denied, { isError: true }),
      result("I could not call it.", {
        permission_denials: [{ tool_name: Q, tool_use_id: "toolu_01", tool_input: {} }],
      }),
    );
    const a = analyseRun({ stdout });
    expect(a.outcome).toBe("no-tool-call");
    expect(a.detail).toContain("haven't granted it");
  });

  it("other ends without a successful call: no tool result, max turns, a non-auth error", () => {
    const noResult = analyseRun({ stdout: jsonl(init(), call(), result("")) });
    expect(noResult.outcome).toBe("no-tool-call");
    expect(noResult.detail).toContain("no tool result came back");
    const maxTurns = analyseRun({
      stdout: jsonl(init(), result("", { subtype: "error_max_turns", is_error: true, errors: [] })),
    });
    expect(maxTurns.outcome).toBe("no-tool-call");
    expect(maxTurns.detail).toContain("error_max_turns");
    const credit = analyseRun({
      stdout: jsonl(init(), result("Credit balance is too low", { is_error: true })),
    });
    expect(credit.outcome).toBe("no-tool-call");
    expect(credit.detail).toContain("Credit balance is too low");
    const deniedOther = analyseRun({
      stdout: jsonl(
        init(),
        result("done", { permission_denials: [{ tool_name: "ToolSearch", tool_use_id: "t" }] }),
      ),
    });
    expect(deniedOther.notes.join(" ")).toContain("ToolSearch");
  });

  it("a result subtype other than success is an error even when is_error is false [QA-2-018]", () => {
    const sub = { subtype: "error_max_turns", is_error: false };
    const before = analyseRun({ stdout: jsonl(init(), result("", sub)) });
    expect(before.outcome).toBe("no-tool-call");
    expect(before.detail).toContain(
      "ended with an error (error_max_turns) before the tool was called",
    );
    const n = hex12();
    const after = analyseRun({
      stdout: jsonl(init(), call(), toolResult(withStructured(n)), result("", sub)),
    });
    expect(after.outcome).toBe("visible");
    expect(after.notes.join(" ")).toContain(
      "the run ended with an error after the tool call: error_max_turns",
    );
  });

  it("timeout (exit 6) wins over partial evidence, which is kept as a note", () => {
    const n = hex12();
    const stdout = jsonl(init(), call(), toolResult(withStructured(n)));
    const a = analyseRun({ stdout, timedOut: true, timeoutS: 180 });
    expect(a.outcome).toBe("timeout");
    expect(a.exitCode).toBe(EXIT.TIMEOUT);
    expect(a.visible).toBeNull();
    expect(a.detail).toContain("180 s");
    expect(a.notes.join(" ")).toContain("showed a nonce");
  });

  it("malformed (exit 7): no stream-json at all, with the exit code and stderr tail", () => {
    const a = analyseRun({
      stdout: "",
      stderr: "error: unknown option '--strict-mcp-config'\n",
      exitCode: 1,
    });
    expect(a.outcome).toBe("malformed");
    expect(a.exitCode).toBe(EXIT.MALFORMED);
    expect(a.detail).toContain("exit 1");
    expect(a.detail).toContain("unknown option");
  });

  it("malformed (exit 7): only garbage — partial JSON, null, arrays, objects without a type", () => {
    const stdout = [
      '{"type":"system","subtype":"in',
      "null",
      "[1,2]",
      '{"no":"type"}',
      "plain text",
      "42",
    ].join("\n");
    const parsed = parseStreamJson(stdout);
    expect(parsed.events).toEqual([]);
    expect(parsed.badLines).toBe(6);
    const a = analyseRun({ stdout });
    expect(a.outcome).toBe("malformed");
    expect(a.notes.join(" ")).toContain("6 output line(s)");
  });

  it("malformed (exit 7): the result line is truncated — even though the tool result showed the nonce", () => {
    const n = hex12();
    const full = run(withStructured(n), `NONCE ${n}`).trimEnd();
    const cut = full.slice(0, full.length - 20); // the last line (the result) loses its tail
    const a = analyseRun({ stdout: cut });
    expect(a.outcome).toBe("malformed");
    expect(a.visible).toBeNull();
    expect(a.detail).toContain("without a result event");
    expect(a.notes.join(" ")).toContain("showed a nonce");
  });

  it("a stray non-JSON line and CRLF endings do not spoil an intact transcript", () => {
    const n = hex12();
    const lines = run(withStructured(n), `NONCE ${n}`).trimEnd().split("\n");
    lines.splice(2, 0, "Warning: something printed to stdout", "");
    const a = analyseRun({ stdout: lines.join("\r\n") });
    expect(a.outcome).toBe("visible");
    expect(a.notes.join(" ")).toContain("1 output line(s)");
  });

  it("a spawn failure is a setup error (exit 2), and no init means no version", () => {
    const a = analyseRun({ stdout: "", spawnError: "spawn claude ENOENT" });
    expect(a.outcome).toBe("cli-missing");
    expect(a.exitCode).toBe(EXIT.SETUP);
    expect(a.detail).toContain("--claude <path>");
    expect(a.version).toBeNull();
  });

  it("never throws on hostile shapes", () => {
    const hostile = [
      { type: "assistant", message: "x" },
      { type: "assistant", message: { content: [null, 1, { type: "tool_use" }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: 5 }] } },
      { type: "user", message: { content: "a string" }, tool_use_result: { nonce: 5 } },
      { type: "system", subtype: "init", claude_code_version: 7, mcp_servers: [null] },
      { type: "result", result: { not: "a string" }, permission_denials: [null, 3] },
    ];
    const a = analyseRun({ stdout: jsonl(...hostile) });
    expect(a.visible).toBeNull();
    expect(a.version).toBeNull();
  });

  it("terminal output is one safe line", () => {
    expect(oneLine("a\u001b[31mb\nc\u0007d")).toBe("a [31mb c d");
    expect(oneLine("x".repeat(500), 10)).toHaveLength(10);
  });
});

describe("the MCP config, the command and the report", () => {
  it("the temp MCP config is exactly one stdio server: this node + the fixture launcher, no env", () => {
    const repo = "/repo/root";
    const cfg = buildMcpConfig({ nodePath: "/usr/local/bin/node", repoRoot: repo });
    expect(cfg).toEqual({
      mcpServers: {
        effx: {
          command: "/usr/local/bin/node",
          args: [path.join(repo, "tests", "smoke", "fixture-serve.mjs"), "core"],
        },
      },
    });
    expect(JSON.parse(JSON.stringify(cfg))).toEqual(cfg);
    expect(existsSync(path.join(ROOT, "tests", "smoke", "fixture-serve.mjs"))).toBe(true);
    // the launcher takes the toolset as its first argument; "core" is one it accepts
    expect(toolsetArg("core")).toBe("core");
  });

  it("the claude command: print mode, strict MCP config, only espn_debug_echo pre-approved, stream-json, no session record", () => {
    const args = buildClaudeArgs({ configPath: "/tmp/x/mcp.json" });
    expect(args).toEqual([
      "-p",
      PROMPT,
      "--mcp-config",
      "/tmp/x/mcp.json",
      "--strict-mcp-config",
      "--allowedTools",
      "mcp__effx__espn_debug_echo",
      "--max-turns",
      String(MAX_TURNS),
      "--output-format",
      "stream-json",
      "--verbose",
      // the session record would land in ~/.claude/projects, outside the temp dir (QA-2-016)
      "--no-session-persistence",
    ]);
    // the CLI's --mcp-config and --allowedTools are variadic: each must be followed by an option
    for (const opt of ["--mcp-config", "--allowedTools"]) {
      const i = args.indexOf(opt);
      expect(args[i + 2]?.startsWith("--"), opt).toBe(true);
    }
    expect(args.join(" ")).not.toMatch(/dangerously|bypassPermissions|--permission-mode/);
    expect(PROMPT).toContain(Q);
    expect(PROMPT).toContain("NO NONCE");
    expect(PROMPT).toMatch(/never guess or invent/i);
  });

  it("the HANDOFF line uses the LOCAL calendar date", () => {
    const lateEvening = new Date(2026, 9, 6, 23, 59);
    expect(isoDate(lateEvening)).toBe("2026-10-06");
    expect(handoffLine("2.1.238", true, lateEvening)).toBe(
      "A11b Claude Code 2.1.238: structuredContent visible to the model: yes (2026-10-06)",
    );
    expect(handoffLine(null, false, new Date(2027, 0, 2))).toBe(
      "A11b Claude Code (version unknown): structuredContent visible to the model: no (2027-01-02)",
    );
  });

  it("a verdict goes to stdout with the HANDOFF line last; a failure goes to stderr only", () => {
    const n = hex12();
    const yes = formatReport(
      analyseRun({ stdout: run(withStructured(n), `NONCE ${n}`) }),
      new Date(2026, 9, 6),
    );
    expect(yes.stderr).toEqual([]);
    expect(yes.stdout[0]).toContain("visible to the model: yes");
    expect(yes.stdout.at(-2)).toBe('Record in docs/HANDOFF.md "Stack facts" (plan 10 A11b):');
    expect(yes.stdout.at(-1)).toBe(
      "A11b Claude Code 9.8.7: structuredContent visible to the model: yes (2026-10-06)",
    );
    const fail = formatReport(analyseRun({ stdout: "" }), new Date());
    expect(fail.stdout).toEqual([]);
    expect(fail.stderr[0]).toMatch(/^a17-check: no verdict \(malformed\)/);
  });

  it("options: defaults, values, and refusals", () => {
    expect(parseOptions([])).toEqual({
      help: false,
      timeoutS: DEFAULT_TIMEOUT_S,
      claude: "claude",
    });
    expect(
      parseOptions(["--timeout", "2.5", "--claude", "/x/claude", "--save", "t.jsonl"]),
    ).toEqual({
      help: false,
      timeoutS: 2.5,
      claude: "/x/claude",
      save: "t.jsonl",
    });
    expect(parseOptions(["--from", "t.jsonl"]).from).toBe("t.jsonl");
    expect(parseOptions(["-h"]).help).toBe(true);
    for (const bad of [
      ["--timeout", "0"],
      ["--timeout", "-1"],
      ["--timeout", "abc"],
      ["--timeout", "3601"],
      ["--timeout"],
      ["--claude", "--save"],
      ["--bogus"],
      ["positional"],
    ])
      expect(() => parseOptions(bad), bad.join(" ")).toThrow();
  });

  it("parses `claude --version`", () => {
    expect(parseVersion("2.1.238 (Claude Code)\n")).toBe("2.1.238");
    expect(parseVersion("v3.0.0-beta.1")).toBe("3.0.0-beta.1");
    expect(parseVersion("Claude Code")).toBeNull();
  });

  it("answer tokens: standalone 12-hex only, lower-cased, de-duplicated", () => {
    const n = hex12();
    expect(findAnswerTokens(`NONCE ${n}. Again: ${n.toUpperCase()}`)).toEqual([n]);
    expect(findAnswerTokens(`r-${n} ${n}0 x${n}`)).toEqual([]);
  });
});
