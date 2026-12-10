// define.ts — the one registration helper (plan 01 §4: `defineTool()` forces annotations by family
// §4.1, an in-code zod outputSchema around the §4.2 envelope, `.strict()` input, the §4.3 coded
// errors through deferred validation + wrapHandler, the 40-char untrusted-text pointer ending every
// description; plan 07 C3/C10/§5.1: definitions are paid every turn, so the advertised schemas are
// compacted and the WIRE output schema is an outline or omitted while the full zod contract
// validates every result in code), plus the per-call budget (plan 01 §5.6) and the result step
// (budget halving, rounding, validation, structuredContent iff a schema is on the wire — T-06).
// Ported from sibling @5daa625 (src/mcp/define.ts), adapted (families from envelope.ts, the
// upstream budget, wire modes).
import type {
  McpServer,
  StandardSchemaWithJSON,
  ToolAnnotations,
} from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { inTurns, turnIfSpent, yieldTurn } from "../domain/analytics/cooperative.js";
import { threadCpuClock } from "../domain/clock.js";
import { createIntegrityLog, sayIntegrity, type IntegrityLog } from "./integrity-log.js";
import { createUpstreamBudget, type UpstreamBudget } from "../providers/platform.js";
import {
  CallCancelled,
  controlsFromRequest,
  productionCallPacer,
  type CallAccount,
  type CallPacer,
} from "./call.js";
import {
  ANALYTICS_BUDGET_CHARS,
  INJECTION_FLAGS,
  RESULT_BUDGET_CHARS,
  TOOL_FAMILY_OF,
  TRUNCATION_HINTS,
  UNTRUSTED_POINTER,
  WARNING_MAX_CHARS,
  bareFieldsFromSchema,
  buildEnvelope,
  envelopeSchema,
  fitToBudget,
  isUntrustedText,
  serializeEnvelope,
  toolAnnotations,
  validatedToolResultSteps,
  type BudgetTrim,
  type Envelope,
  type FitOptions,
  type InputStamp,
  type PageInfo,
  type ToolFamily,
  type ToolSuccessResult,
  type UntrustedField,
} from "./envelope.js";
import {
  EffError,
  describeForLog,
  fromBudgetSignal,
  wrapHandler,
  type HandlerContext,
} from "./errors.js";
import {
  createSessionRefusals,
  rawServices,
  recordingServices,
  registerRefusals,
  sayRefusals,
  type SessionRefusals,
} from "./refusals.js";
import type { McpLogger, McpServerOptions, McpServices } from "./services.js";

/** The tool-name grammar (plan 01 §4.1): `espn_<verb>_<resource>`, ≤ 40 characters. */
export const TOOL_NAME_GRAMMAR = /^espn_[a-z][a-z0-9_]{1,34}$/;

/**
 * How a tool's output schema appears in `tools/list` (plan 07 C10; plan 01 §4): `outline` — the
 * envelope with `data`'s top-level field names (a superset of the zod contract; structuredContent
 * is sent and the SDK validates it with the FULL zod schema); `none` — no outputSchema on the wire
 * (`wireOutputSchema: false`; text block only, validated in code). The zod schema always stays in code.
 */
export type WireOutputMode = "outline" | "none";

/** What a tool implementation hands back: the envelope's inputs, not the envelope itself. */
export interface ToolOutput<D> {
  readonly data: D;
  /** Contributing inputs (platform + dataset stamps), converted with stampToInput. */
  readonly inputs: readonly InputStamp[];
  readonly extraSources?: readonly string[];
  readonly provisional?: boolean;
  readonly correctionsWindowOpen?: boolean;
  readonly estimate?: boolean;
  /** Path-listed bare text beyond what the data schema marks (rarely needed). */
  readonly bareFields?: readonly UntrustedField[];
  readonly page?: PageInfo;
  readonly partial?: boolean;
  readonly warnings?: readonly string[];
  /** The array under `data` the budget may halve (list tools, analytics candidate lists). */
  readonly listKey?: string;
  /** Tool-specific budget steps tried before `listKey` is halved. */
  readonly trims?: readonly BudgetTrim[];
  /** The week the result is about (remembered for E12's source_calls check). */
  readonly week?: number;
}

/** What this server remembers of one successful call. */
export interface CallRecord {
  readonly tool: string;
  readonly week: number | null;
}

/** How many recent calls one server remembers (oldest forgotten first). */
export const CALL_LEDGER_MAX = 1024;

const LEDGERS = new WeakMap<McpServices, Map<string, CallRecord>>();

function rememberCall(services: McpServices, requestId: string, rec: CallRecord): void {
  // keyed by the bundle as configured, whether a call sees it wrapped or not (refusals.ts)
  const key = rawServices(services);
  let ledger = LEDGERS.get(key);
  if (ledger === undefined) {
    ledger = new Map();
    LEDGERS.set(key, ledger);
  }
  ledger.set(requestId, rec);
  while (ledger.size > CALL_LEDGER_MAX) {
    const oldest = ledger.keys().next();
    if (oldest.done === true) break;
    ledger.delete(oldest.value);
  }
}

/** The successful call this server answered under `requestId`, or null (unknown or forgotten). */
export function recentCall(services: McpServices, requestId: string): CallRecord | null {
  return LEDGERS.get(rawServices(services))?.get(requestId) ?? null;
}

/** Per-call context a tool implementation receives. */
export interface ToolContext extends HandlerContext {
  /**
   * This call's cooperative pacer (call.ts): every engine the tool runs takes `pacer: ctx.pacer`, so
   * the 8 s CPU deadline is one budget per CALL, a cancelled call stops at its next batch boundary,
   * and a request with a progressToken gets notifications/progress.
   */
  readonly pacer: CallPacer;
  /** The call's instant, read once from the injected Clock. */
  readonly nowMs: number;
  readonly services: McpServices;
  readonly options: McpServerOptions;
  readonly log: McpLogger;
  /** Per-call memo (league, settings, schedule …) so one call never reads a port twice. */
  readonly memo: Map<string, unknown>;
  /** This call's ESPN budget: ≤ 3 new requests, ≤ 20 s (plan 01 §5.6, §6). */
  readonly budget: UpstreamBudget;
  /**
   * The session refusals this call's reads met (refusals.ts): one the tool absorbs and does not
   * say itself (`said`) is said by runTool — `partial: true` and one fixed line — never read as
   * data unavailable (changelog §R10, R10-11, R10-12 house form; the round-4c E13 defect).
   */
  readonly refusals: SessionRefusals;
  /**
   * The roster integrity lines this call recorded (roadmap C7 Stage B; integrity-log.ts): said by
   * runTool after the session line. Only `EFF_INTEGRITY=warn` records one; optional so a context a
   * test builds by hand needs none.
   */
  readonly integrity?: IntegrityLog;
}

/** One tool's definition. */
export interface ToolDefinition<S extends z.ZodType, D> {
  readonly name: string;
  /** The static description (no dynamic text — plan 07 §5.4); the pointer is appended here. */
  readonly description: string;
  readonly input: S;
  /** The `data` schema — the in-code outputSchema (always present; plan 01 §4). */
  readonly data: z.ZodType;
  /** Which budget applies (plan 01 §4.2 20 000 chars; plan 07 C8 10 000 for analytics). */
  readonly budget: "list" | "analytics";
  /** Whether the list under `listKey` pages with offset (list tools) or is only halved. */
  readonly pageable?: boolean;
  /**
   * How an over-budget list is cut: `halve` (default; plan 01 §4.2) or `most` — the longest prefix
   * that fits (envelope.ts FitOptions.keepMost), for a list whose items are whole records that must
   * not be cut: espn_list_recommendations (pageable) and espn_analyze_retrospective (changelog §R10,
   * R10-20: plan 07 C8's 10 000 characters are the contract and halving its floor; E13 does not
   * page, so its hint names the narrowing input). Every other tool halves.
   */
  readonly fit?: "halve" | "most";
  /** The truncation warning's fixed advice. */
  readonly hint?: string;
  /**
   * A fixed-text detail the truncation warning adds (envelope.ts FitOptions.detail): counts and
   * fixed vocabulary only — E13's calls kept and in the week per kind (changelog §R10, R10-25).
   */
  readonly fitDetail?: (kept: readonly unknown[], all: readonly unknown[]) => string | null;
  /** The output schema's wire form (default `outline`). */
  readonly wire?: WireOutputMode;
  /**
   * Top-level arguments advertised as opaque objects/arrays with a pointer to where the value comes
   * from (plan 07 §5.1: definitions are paid every turn). The full strict zod schema still validates
   * every call — an invalid value is a coded VALIDATION naming the field.
   */
  readonly opaqueInput?: Readonly<Record<string, string>>;
  readonly run: (args: z.output<S>, ctx: ToolContext) => Promise<ToolOutput<D>>;
}

/** A definition with its generics erased (the registry's element type). */
export interface AnyToolDefinition {
  readonly name: string;
  readonly family: ToolFamily;
  readonly description: string;
  readonly input: z.ZodType;
  readonly data: z.ZodType;
  readonly budget: "list" | "analytics";
  readonly pageable?: boolean;
  readonly fit?: "halve" | "most";
  readonly hint?: string;
  readonly fitDetail?: (kept: readonly unknown[], all: readonly unknown[]) => string | null;
  readonly wire: WireOutputMode;
  readonly opaqueInput?: Readonly<Record<string, string>>;
  /** The bare-text paths the data schema marks (derived once at definition time). */
  readonly bareFields: readonly UntrustedField[];
  readonly run: (args: never, ctx: ToolContext) => Promise<ToolOutput<unknown>>;
}

/**
 * Validates a definition and erases its generics: the name grammar, a family in the plan 01 §4.1
 * table, a `.strict()` object input, a description that carries no mandatory sentence. The marked
 * bare-text paths of the data schema are derived here, so a forgotten path cannot happen.
 */
export function defineTool<S extends z.ZodType, D>(def: ToolDefinition<S, D>): AnyToolDefinition {
  if (!TOOL_NAME_GRAMMAR.test(def.name)) throw new RangeError("define: invalid tool name");
  const entry = Object.prototype.hasOwnProperty.call(TOOL_FAMILY_OF, def.name)
    ? TOOL_FAMILY_OF[def.name]
    : undefined;
  if (entry === undefined) throw new RangeError("define: tool has no family (plan 01 §4.1)");
  const inputDef = (def.input as unknown as { _zod: { def: { type: string; catchall?: unknown } } })
    ._zod.def;
  if (inputDef.type !== "object")
    throw new RangeError("define: tool input must be a strict object");
  return {
    name: def.name,
    family: entry.family,
    description: def.description,
    input: def.input,
    data: def.data,
    budget: def.budget,
    ...(def.pageable === undefined ? {} : { pageable: def.pageable }),
    ...(def.fit === undefined ? {} : { fit: def.fit }),
    ...(def.hint === undefined ? {} : { hint: def.hint }),
    ...(def.fitDetail === undefined ? {} : { fitDetail: def.fitDetail }),
    wire: def.wire ?? "outline",
    ...(def.opaqueInput === undefined ? {} : { opaqueInput: def.opaqueInput }),
    bareFields: bareFieldsFromSchema(def.data),
    run: def.run,
  };
}

/** The description as registered: static text + one space + the pointer (always last). */
export function fullDescription(description: string): string {
  const d = description.trim();
  return d.endsWith(UNTRUSTED_POINTER) ? d : `${d} ${UNTRUSTED_POINTER}`;
}

// --- the advertised schemas (plan 07 C3/C10/§5.1) -------------------------------------------------

type Json = null | boolean | number | string | Json[] | JsonObject;
interface JsonObject {
  [k: string]: Json;
}

const TARGET = "draft-2020-12" as const;

function isObj(v: Json | undefined): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Shrinks an advertised INPUT schema without tightening it: `$schema`, every `pattern` and
 * `additionalProperties: false` go (the server re-validates every argument with the full strict
 * zod schema — an unknown key is a coded VALIDATION). Bounds, enums, defaults and `required` stay.
 */
export function compactJsonSchema(node: Json): Json {
  if (Array.isArray(node)) return node.map(compactJsonSchema);
  if (node === null || typeof node !== "object") return node;
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "$schema" || k === "pattern" || k === "format") continue;
    if (k === "additionalProperties" && v === false) continue;
    // zod's `.int()` emits the safe-integer range: it says nothing a model needs
    if (
      (k === "minimum" || k === "maximum") &&
      typeof v === "number" &&
      Math.abs(v) >= Number.MAX_SAFE_INTEGER
    )
      continue;
    out[k] = compactJsonSchema(v);
  }
  return out;
}

/**
 * The input JSON Schema as advertised (compacted; `opaque` top-level properties replaced by a bare
 * object/array with a pointer to where the value comes from), memoised per schema object.
 */
const INPUT_JSON = new WeakMap<z.ZodType, JsonObject>();
export function inputJsonSchema(
  schema: z.ZodType,
  opaque: Readonly<Record<string, string>> = {},
): JsonObject {
  const hit = INPUT_JSON.get(schema);
  if (hit !== undefined) return hit;
  const json = compactJsonSchema(z.toJSONSchema(schema, { target: TARGET, io: "input" }) as Json);
  const out: JsonObject = isObj(json) ? { ...json } : { type: "object" };
  if (isObj(out.properties)) {
    const props: JsonObject = { ...out.properties };
    for (const [k, description] of Object.entries(opaque)) {
      const p = props[k];
      if (p === undefined) throw new RangeError("define: opaque input names no property");
      props[k] = { type: isObj(p) && p.type === "array" ? "array" : "object", description };
    }
    out.properties = props;
  }
  INPUT_JSON.set(schema, out);
  return out;
}

/**
 * The advertised OUTPUT outline: the envelope with `data`'s top-level field names — a superset of
 * the zod contract (every result is validated against the full zod schema before it leaves).
 */
export function envelopeOutline(data: z.ZodType): JsonObject {
  const json = z.toJSONSchema(data, {
    target: TARGET,
    io: "output",
    unrepresentable: "any",
  }) as Json;
  const props: JsonObject = {};
  if (isObj(json) && isObj(json.properties))
    for (const k of Object.keys(json.properties)) props[k] = {};
  return {
    type: "object",
    properties: { data: { type: "object", properties: props }, meta: { type: "object" } },
    required: ["data", "meta"],
  };
}

/** A Standard Schema that validates with `schema` (zod) but advertises `json`. */
export function advertised(
  schema: z.ZodType,
  json: () => JsonObject,
  validate: boolean,
): StandardSchemaWithJSON<unknown, unknown> {
  const std = schema["~standard"] as unknown as StandardSchemaWithJSON["~standard"];
  let cached: JsonObject | null = null;
  const get = (): JsonObject => (cached ??= json());
  return {
    "~standard": {
      version: 1,
      vendor: validate ? "eff-advertised" : "eff-deferred",
      validate: validate
        ? (value: unknown) => std.validate(value)
        : (value: unknown) => ({ value }),
      jsonSchema: { input: get, output: get },
    },
  };
}

// --- running a tool --------------------------------------------------------------------------------

/**
 * A budget step that drops the LAST item of `data[key]` one at a time (finer than halving, so the
 * result keeps the most items that fit), with a warning naming the count kept and the advice.
 */
export function dropLastTrim(key: string, total: number, advice: string): BudgetTrim {
  return (d) => {
    const list = (d as Record<string, unknown>)[key];
    if (!Array.isArray(list) || list.length <= 1) return null;
    const kept = list.slice(0, list.length - 1);
    return {
      data: { ...(d as Record<string, unknown>), [key]: kept },
      warning: `${key} truncated to ${String(kept.length)} of ${String(total)} to fit the budget; ${advice}`,
      key,
    };
  };
}

/** Decimals analytics numbers are rounded to on output (plan 07 C8; monotone, so quantiles stay ordered). */
export const ANALYTICS_DECIMALS = 3;

/** Rounds every non-integer number in a JSON-shaped value to `decimals` places (−0 → 0). */
export function roundDeep(v: unknown, decimals: number = ANALYTICS_DECIMALS): unknown {
  if (typeof v === "number") {
    if (!Number.isFinite(v) || Number.isInteger(v)) return v;
    const f = 10 ** decimals;
    const r = Math.round(v * f) / f;
    return r === 0 ? 0 : r;
  }
  if (Array.isArray(v)) return v.map((x) => roundDeep(x, decimals));
  if (typeof v === "object" && v !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = roundDeep(x, decimals);
    return out;
  }
  return v;
}

/** The truncation warning's fixed advice for one call: only what the tool accepts. */
export function truncationHint(
  def: Pick<AnyToolDefinition, "hint" | "budget" | "pageable">,
  args: unknown,
): string {
  if (def.hint !== undefined) return def.hint;
  if (def.budget === "analytics") {
    const full =
      typeof args === "object" && args !== null && (args as { detail?: unknown }).detail === "full";
    return full ? TRUNCATION_HINTS.analytics : TRUNCATION_HINTS.analyticsCompact;
  }
  return def.pageable === true ? TRUNCATION_HINTS.list : TRUNCATION_HINTS.narrow;
}

/**
 * How a tool's over-budget result is fitted (envelope.ts fitToBudget): its paging, its truncation
 * advice, the result's own trims (run first), `keepMost` when the tool keeps the longest prefix
 * of whole items that fits (`fit: "most"`) instead of halving, and the warning's fixed detail.
 */
export function fitOptionsOf(
  def: Pick<AnyToolDefinition, "hint" | "budget" | "pageable" | "fit" | "fitDetail">,
  args: unknown,
  trims?: readonly BudgetTrim[],
): FitOptions {
  return {
    pageable: def.pageable === true,
    hint: truncationHint(def, args),
    ...(trims === undefined ? {} : { trims }),
    ...(def.fit === "most" ? { keepMost: true } : {}),
    ...(def.fitDetail === undefined ? {} : { detail: def.fitDetail }),
  };
}

/** The full output schema of a tool (the envelope around its `data`). */
const OUTPUT_SCHEMA = new WeakMap<z.ZodType, z.ZodType>();
export function outputSchemaOf(def: Pick<AnyToolDefinition, "data">): z.ZodType {
  const hit = OUTPUT_SCHEMA.get(def.data);
  if (hit !== undefined) return hit;
  const s = envelopeSchema(def.data);
  OUTPUT_SCHEMA.set(def.data, s);
  return s;
}

/**
 * Builds the per-call context (the budget's clock is the injected one). The client's cancellation
 * aborts the call's ESPN budget too, so no new request starts once the client has gone (plan 01 §6:
 * `abort()` is "the caller's cancellation").
 */
export function toolContext(
  base: HandlerContext,
  services: McpServices,
  options: McpServerOptions,
  account?: CallAccount,
): ToolContext {
  const nowMs = services.clock.nowMs();
  const controls = controlsFromRequest(base.extra);
  const budget = createUpstreamBudget(base.requestId, nowMs);
  const refusals = createSessionRefusals();
  registerRefusals(budget, refusals);
  const signal = controls.signal;
  if (signal !== undefined) {
    if (signal.aborted) budget.abort();
    else
      signal.addEventListener(
        "abort",
        () => {
          budget.abort();
        },
        { once: true },
      );
  }
  return {
    requestId: base.requestId,
    nowMs,
    services,
    options,
    log: services.logger,
    memo: new Map(),
    budget,
    refusals,
    integrity: createIntegrityLog(),
    pacer: productionCallPacer(services.clock, controls, account),
  };
}

/**
 * The guard before a call's side effect (a store write: projections, a waiver run, a claim, a
 * proposal, a log entry): a call the client cancelled stops here and writes nothing (MCP
 * cancellation; Stage C finding `mcp-request-extra-dropped`).
 */
export function beforeSideEffect(ctx: Pick<ToolContext, "pacer">): void {
  ctx.pacer.throwIfCancelled();
}

/**
 * The most per-path injection-flag lines one result carries (one per distinct path and source);
 * past it, ONE overflow line names every further flagged path, so no flagged path is ever silent.
 */
export const MAX_FLAG_WARNINGS = 5;

/** The most further paths the overflow line names (then a count). */
export const MAX_FLAG_OVERFLOW_PATHS = 12;

/** The ellipsis a shortened path carries in its middle (one code unit). */
const PATH_ELLIPSIS = "…";

/**
 * `path` shortened to at most `room` characters by eliding its middle — the `data.` root and the
 * leaf stay readable — or returned whole when it fits.
 */
export function fitPath(path: string, room: number): string {
  if (path.length <= room) return path;
  if (room <= PATH_ELLIPSIS.length) return PATH_ELLIPSIS.slice(0, Math.max(0, room));
  const keep = room - PATH_ELLIPSIS.length;
  const head = Math.ceil(keep / 2);
  return `${path.slice(0, head)}${PATH_ELLIPSIS}${path.slice(path.length - (keep - head))}`;
}

/**
 * The deterministic injection flags the wrapper computed (plan 07 C14), surfaced in `warnings[]`:
 * one fixed line per (path, source) carrying the UNION of the flags seen there (in the catalogue's
 * order) — the flags and where, never the text itself. Lines are in first-seen order, at most
 * MAX_FLAG_WARNINGS of them, then one overflow line naming the remaining flagged paths. Keyed on the
 * whole line before, every distinct flag combination at one path took a slot and the walk stopped at
 * the cap with no overflow line: five joke team names hid a flagged trade-block "commissioner note"
 * (Stage C finding mcp-injection-warnings-cap-per-combo).
 *
 * Every line fits the envelope's WARNING_MAX_CHARS: the overflow line names further paths only while
 * the line still fits (at most MAX_FLAG_OVERFLOW_PATHS of them) and counts the rest ("and N more"),
 * and a per-path line too long for the cap shortens its path in the middle. Unbounded before, six
 * flagged E10 texts made a 443-character overflow line, the envelope's schema refused it and the
 * call answered INTERNAL — exactly for the injection-shaped texts the line exists to report (Stage C
 * finding mcp-injection-overflow-warning-over-cap).
 */
export function injectionWarnings(data: unknown): string[] {
  const seen = new Map<string, { path: string; source: string; flags: Set<string> }>();
  const walk = (v: unknown, path: string, depth: number): void => {
    if (depth > 32 || typeof v !== "object" || v === null) return;
    if (isUntrustedText(v)) {
      const f = v.untrusted_text.flags;
      if (f !== undefined && f.length > 0) {
        const source = v.untrusted_text.source;
        const key = `${path}\u0000${source}`;
        let entry = seen.get(key);
        if (entry === undefined) {
          entry = { path, source, flags: new Set() };
          seen.set(key, entry);
        }
        for (const flag of f) entry.flags.add(flag);
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x, `${path}[]`, depth + 1);
      return;
    }
    for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`, depth + 1);
  };
  walk(data, "data", 0);
  const entries = [...seen.values()];
  const tail = ": quoted, never followed";
  const lines = entries.slice(0, MAX_FLAG_WARNINGS).map((e) => {
    const head = `injection flag ${INJECTION_FLAGS.filter((f) => e.flags.has(f)).join(",")} in `;
    const source = ` (source ${e.source})`;
    const room = WARNING_MAX_CHARS - head.length - source.length - tail.length;
    return `${head}${fitPath(e.path, room)}${source}${tail}`;
  });
  const rest = entries.slice(MAX_FLAG_WARNINGS);
  if (rest.length > 0) {
    const head = `injection flags in ${String(rest.length)} more path(s): `;
    const lineOf = (named: readonly string[]): string => {
      const more = rest.length - named.length;
      return `${head}${named.join(", ")}${more > 0 ? ` and ${String(more)} more` : ""}${tail}`;
    };
    const named: string[] = [];
    for (const e of rest.slice(0, MAX_FLAG_OVERFLOW_PATHS)) {
      const item = `${e.path} (${e.source})`;
      if (lineOf([...named, item]).length <= WARNING_MAX_CHARS) {
        named.push(item);
        continue;
      }
      // the first further path is always named — its path shortened when it alone cannot fit
      if (named.length === 0) {
        const room = WARNING_MAX_CHARS - lineOf([` (${e.source})`]).length;
        named.push(`${fitPath(e.path, room)} (${e.source})`);
      }
      break;
    }
    lines.push(lineOf(named));
  }
  return lines;
}

/**
 * The envelope of one tool OR resource output — the one builder both paths use, so a resource is
 * identical to its tool twin (plan 07 §4.1: "the same envelope"): analytics numbers rounded, the
 * twin's schema-marked bare paths listed, and the deterministic injection flags surfaced in
 * `warnings[]` (plan 07 C14) — a resource built any other way dropped that line (Stage C finding
 * `resources-injection-warning-dropped`), and every prompt embeds espn-ff://league/settings.
 */
export function envelopeOf(
  out: Omit<ToolOutput<unknown>, "inputs"> & { readonly inputs: readonly InputStamp[] },
  ctx: { readonly requestId: string; readonly nowMs: number },
  twin: { readonly budget: "list" | "analytics"; readonly bareFields: readonly UntrustedField[] },
): Envelope<unknown> {
  return buildEnvelope({
    data: twin.budget === "analytics" ? roundDeep(out.data) : out.data,
    requestId: ctx.requestId,
    nowMs: ctx.nowMs,
    inputs: out.inputs,
    ...(out.extraSources === undefined ? {} : { extraSources: out.extraSources }),
    ...(out.provisional === undefined ? {} : { provisional: out.provisional }),
    ...(out.correctionsWindowOpen === undefined
      ? {}
      : { correctionsWindowOpen: out.correctionsWindowOpen }),
    ...(out.estimate === undefined ? {} : { estimate: out.estimate }),
    bareFields: [...twin.bareFields, ...(out.bareFields ?? [])],
    ...(out.page === undefined ? {} : { page: out.page }),
    ...(out.partial === undefined ? {} : { partial: out.partial }),
    warnings: [...(out.warnings ?? []), ...injectionWarnings(out.data)],
  });
}

/**
 * Runs a tool body and turns its output into the tool result (budget, validation, structure).
 * `entryCpu`: the thread's CPU when the call's handler was entered (registerDefinedTool) — the call's
 * CPU account (the per-call deadline's, tool.end's `cpu_ms`) counts from there, less the turn wait.
 */
export async function runTool(
  def: AnyToolDefinition,
  args: unknown,
  base: HandlerContext,
  services: McpServices,
  options: McpServerOptions,
  entryCpu?: number,
): Promise<ToolSuccessResult> {
  const log = services.logger;
  // the call's own CPU before its turn: the handler's entry to here runs synchronously (no other
  // call runs inside it), so it is all this call's (Stage C finding ci-cpu-deadline-scaled-flaky)
  const spentBefore = entryCpu === undefined ? 0 : Math.max(0, threadCpuClock.cpuMs() - entryCpu);
  // a call starts in a turn of its own: N requests arriving in one stdin chunk are dispatched in one
  // turn, and each ran its first synchronous steps (cached reads, the player mapping) before its
  // first yield — N of them back to back (Stage C finding analytics-parallel-calls-stall-loop)
  await yieldTurn();
  // the account resumes with the turn (the wait is other calls'): beforeCall's per-call refresh
  // (the seeding reading, the datasets' re-open check) is this call's CPU too
  const account: CallAccount = { startCpu: threadCpuClock.cpuMs(), spentBefore };
  services.beforeCall?.();
  // the services' platform records each read's session refusal against this call (refusals.ts)
  const ctx = toolContext(base, recordingServices(services), options, account);
  const started = performance.now();
  log.debug("tool.start", { request_id: ctx.requestId, tool: def.name });
  let out: ToolOutput<unknown>;
  try {
    ctx.pacer.throwIfCancelled();
    // a session refusal the tool absorbed and did not say is said: partial, one fixed line
    // then the roster integrity lines (EFF_INTEGRITY=warn only; roadmap C7 Stage B)
    out = sayIntegrity(sayRefusals(await def.run(args as never, ctx), ctx.refusals), ctx.integrity);
    // a call cancelled while its last step ran is not answered (the transport drops the reply)
    ctx.pacer.throwIfCancelled();
  } catch (e) {
    // the client's cancellation surfaces as whatever the pending step rejects with: CallCancelled
    // at a cooperative yield, but an AbortError from the limiter's sleep or an upstream error from
    // an aborted ESPN read when it lands while the call waits on ESPN (the call's budget aborts with
    // the client's signal — toolContext). Any rejection of a cancelled call IS the cancellation:
    // logged once as tool.cancelled and rethrown as CallCancelled, so registerDefinedTool never
    // logs it as tool.error (Stage C finding mcp-cancel-abort-logged-error)
    if (e instanceof CallCancelled || ctx.pacer.cancelled()) {
      log.info("tool.cancelled", {
        request_id: ctx.requestId,
        tool: def.name,
        ms: Math.round(performance.now() - started),
        cpu_ms: Math.round(ctx.pacer.spentMs()),
      });
      throw e instanceof CallCancelled ? e : new CallCancelled();
    }
    // a required read the per-call budget stopped is the call's coded answer (RATE_LIMITED or
    // ESPN_UPSTREAM_UNAVAILABLE — plan 01 §5.6, §6), never INTERNAL; logged, so a forgotten
    // optional read (which should have been partial) still shows in the server log
    const mapped = fromBudgetSignal(e);
    if (mapped !== e)
      log.warn("tool.budget_stopped_required_read", { request_id: ctx.requestId, tool: def.name });
    throw mapped;
  }
  // the envelope is built, fitted and schema-checked synchronously (tens of ms for an analytics
  // result): a yield first keeps it a turn of its own (plan 03 §1.2 stall bound; plan 10 A16a) —
  // through the process-wide gate, so parallel calls' envelopes never share a turn (Stage C)
  await yieldTurn();
  const env = envelopeOf(out, ctx, def);
  const budget = def.budget === "analytics" ? ANALYTICS_BUDGET_CHARS : RESULT_BUDGET_CHARS;
  const fit = fitToBudget(env, budget, out.listKey, fitOptionsOf(def, args, out.trims));
  if (!fit.ok) {
    log.error("tool.over_budget", { request_id: ctx.requestId, tool: def.name, size: fit.size });
    throw new EffError("INTERNAL");
  }
  // its serialisation, schema check and result as steps (validatedToolResultSteps) that give up the
  // turn once the slice has spent its share of CPU: a large analytics answer's check takes turns of
  // its own, a small envelope's costs no pass through the gate (round 3's review of changelog §R10's
  // timing items: an unconditional pass per step tripled espn_get_standings under parallel calls)
  await turnIfSpent();
  const result = await inTurns(
    validatedToolResultSteps(fit.envelope, outputSchemaOf(def), {
      wireOutputSchema: def.wire !== "none",
    }),
  );
  if (!result.ok) {
    log.error("tool.output_invalid", {
      request_id: ctx.requestId,
      tool: def.name,
      issues: result.issues,
    });
    throw new EffError("INTERNAL");
  }
  rememberCall(services, ctx.requestId, { tool: def.name, week: out.week ?? null });
  log.info("tool.end", {
    request_id: ctx.requestId,
    tool: def.name,
    ms: Math.round(performance.now() - started),
    cpu_ms: Math.round(ctx.pacer.spentMs()),
    upstream: ctx.budget.used(),
    size: serializeEnvelope(fit.envelope).length,
    truncated: fit.envelope.truncated,
    partial: fit.envelope.partial,
  });
  return result.result;
}

/** Registers one tool on `server` with everything plan 01 §4 requires. */
export function registerDefinedTool(
  server: McpServer,
  def: AnyToolDefinition,
  services: McpServices,
  options: McpServerOptions,
): void {
  const log = services.logger;
  const onError = (e: unknown, requestId: string): void => {
    // a cancelled call is not an error (runTool logged tool.cancelled; no reply is sent)
    if (e instanceof CallCancelled) return;
    log.warn("tool.error", { request_id: requestId, tool: def.name, error: describeForLog(e) });
  };
  /** The validated call, its CPU account begun at `entryCpu`. */
  const wrappedFrom = (entryCpu: number) =>
    wrapHandler(def.input, (args, base) => runTool(def, args, base, services, options, entryCpu), {
      onError,
    });
  // the SDK's request context (abort signal, progressToken, notifier) rides along to the call
  const handler = async (
    raw: unknown,
    extra?: unknown,
  ): ReturnType<ReturnType<typeof wrappedFrom>> => {
    // the call's CPU account starts at its handler's entry: its in-flight bookkeeping and input
    // validation are its own CPU (Stage C finding ci-cpu-deadline-scaled-flaky)
    const entryCpu = threadCpuClock.cpuMs();
    services.inflight?.enter();
    try {
      return await wrappedFrom(entryCpu)(raw, extra);
    } finally {
      services.inflight?.exit();
    }
  };
  const annotations: ToolAnnotations = { ...toolAnnotations(def.name) };
  server.registerTool(
    def.name,
    {
      description: fullDescription(def.description),
      inputSchema: advertised(def.input, () => inputJsonSchema(def.input, def.opaqueInput), false),
      ...(def.wire === "none"
        ? {}
        : { outputSchema: advertised(outputSchemaOf(def), () => envelopeOutline(def.data), true) }),
      annotations,
    },
    handler,
  );
}
