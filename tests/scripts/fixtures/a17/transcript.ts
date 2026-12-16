// transcript.ts — hand-written Claude Code stream-json lines for the scripts/dev/a17-check.mjs tests
// (plan 10 A11b, the copy count), in the shape the 2.1 CLI emits. The envelope is built by the
// server's own buildEnvelope around a fresh nonce, so its request_id (`r-<12 hex>`) is a decoy the
// check must never read as the nonce. Placeholders only: the session id is in the fake GUID range.
// Ported from sibling @8e23d47 (tests/lint/a17-check.test.ts helpers), adapted.
import { randomBytes } from "node:crypto";
import { SERVER_NAME, qualifiedTool } from "../../../../scripts/dev/a17-check.mjs";
import { buildEnvelope } from "../../../../src/mcp/envelope.js";
import { DEBUG_ECHO_TEXT } from "../../../../src/mcp/tools/debug.js";

export type Ev = Record<string, unknown>;

export const Q = qualifiedTool();
export const SESSION = "00000000-0000-4000-8000-000000000001";
export const VERSION = "9.8.7";

/** A fresh 12-hex value. */
export const hex12 = (): string => randomBytes(6).toString("hex");

export function init(over: Ev = {}): Ev {
  return {
    type: "system",
    subtype: "init",
    cwd: "/tmp/eff-a17-x/work",
    session_id: SESSION,
    tools: ["Bash", "Read", Q],
    mcp_servers: [{ name: SERVER_NAME, status: "connected" }],
    model: "claude-test-model",
    permissionMode: "default",
    apiKeySource: "none",
    claude_code_version: VERSION,
    ...over,
  };
}

export function call(id = "toolu_01", name = Q): Ev {
  return {
    type: "assistant",
    message: {
      role: "assistant",
      model: "claude-test-model",
      content: [{ type: "tool_use", id, name, input: {} }],
    },
    parent_tool_use_id: null,
    session_id: SESSION,
  };
}

export function toolResult(
  content: unknown,
  opts: { id?: string; isError?: boolean; record?: unknown } = {},
): Ev {
  return {
    type: "user",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: opts.id ?? "toolu_01",
          content,
          ...(opts.isError === true ? { is_error: true } : {}),
        },
      ],
    },
    parent_tool_use_id: null,
    session_id: SESSION,
    ...(opts.record === undefined ? {} : { tool_use_result: opts.record }),
  };
}

export function say(text: string): Ev {
  return {
    type: "assistant",
    message: { role: "assistant", model: "claude-test-model", content: [{ type: "text", text }] },
    parent_tool_use_id: null,
    session_id: SESSION,
  };
}

export function result(text: string, over: Ev = {}): Ev {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 1200,
    num_turns: 2,
    result: text,
    stop_reason: "end_turn",
    session_id: SESSION,
    total_cost_usd: 0,
    permission_denials: [],
    ...over,
  };
}

export const jsonl = (...lines: (Ev | string)[]): string =>
  `${lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n")}\n`;

/** structuredContent exactly as espn_debug_echo builds it (its request_id ends in 12 hex too). */
export const envelope = (nonce: string): Record<string, unknown> =>
  JSON.parse(
    JSON.stringify(
      buildEnvelope({
        data: { nonce },
        requestId: `r-${hex12()}`,
        nowMs: Date.UTC(2026, 9, 6, 12),
        inputs: [],
      }),
    ),
  ) as Record<string, unknown>;

export const TEXT_ONLY = [{ type: "text", text: DEBUG_ECHO_TEXT }];

/** What a client that forwards structuredContent hands the model: the text block + the JSON. */
export const withStructured = (nonce: string): Ev[] => [
  ...TEXT_ONLY,
  { type: "text", text: JSON.stringify(envelope(nonce)) },
];

/** Claude Code's internal record of the full output — it carries structuredContent either way. */
export const record = (nonce: string): Ev => ({
  content: TEXT_ONLY,
  structuredContent: envelope(nonce),
});

/** A complete run in which the model saw `content` and answered `answer`. */
export const run = (content: unknown, answer: string, rec?: unknown): string =>
  jsonl(
    init(),
    call(),
    toolResult(content, rec === undefined ? {} : { record: rec }),
    say(answer),
    result(answer),
  );
