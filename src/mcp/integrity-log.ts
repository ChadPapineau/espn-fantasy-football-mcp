// integrity-log.ts — roadmap C7 Stage B (docs/evals/c7-integrity.md §2 `IntegrityLog`,
// `sayIntegrity`): what one call's roster integrity checks found and have not yet said. Only
// `EFF_INTEGRITY=warn` records a line; under `off` and `log` the log stays empty and sayIntegrity
// returns the tool's output object itself, so the served result is byte-identical (changelog §R21,
// R21-1). runTool applies it after sayRefusals (define.ts), as the session line is applied.
import {
  integrityWarning,
  type IntegrityOutcome,
  type IntegrityReport,
} from "../domain/league/integrity.js";

/** One handled hard finding of a call (a body's, or a cross-view's). */
export interface IntegrityRecord {
  readonly week: number;
  readonly report: IntegrityReport;
  readonly outcome: IntegrityOutcome;
  readonly waiver_window: boolean;
  /** The views named in the line (default `espn:mRoster`). */
  readonly views?: string;
}

/** A call's integrity lines: recorded by the hook, said once by runTool. */
export interface IntegrityLog {
  record(r: IntegrityRecord): void;
  /** The lines not yet said, in record order, without repeats; marks them said. */
  unsaid(): readonly string[];
}

/** A fresh, empty log (one per call; toolContext). */
export function createIntegrityLog(): IntegrityLog {
  const lines: string[] = [];
  let said = 0;
  return {
    record(r) {
      const line = integrityWarning(r.report, {
        week: r.week,
        outcome: r.outcome,
        waiver_window: r.waiver_window,
        ...(r.views === undefined ? {} : { views: r.views }),
      });
      if (line !== null && !lines.includes(line)) lines.push(line);
    },
    unsaid() {
      const out = lines.slice(said);
      said = lines.length;
      return out;
    },
  };
}

/**
 * The call's unsaid integrity lines added to its output: `partial: true` and each line once. With
 * nothing recorded (every `off` and `log` call) the output object is returned unchanged.
 */
export function sayIntegrity<
  T extends { readonly warnings?: readonly string[]; readonly partial?: boolean },
>(out: T, log: IntegrityLog | undefined): T {
  if (log === undefined) return out;
  const lines = log.unsaid();
  if (lines.length === 0) return out;
  const warnings = [...(out.warnings ?? [])];
  for (const l of lines) if (!warnings.includes(l)) warnings.push(l);
  return { ...out, partial: true, warnings };
}
