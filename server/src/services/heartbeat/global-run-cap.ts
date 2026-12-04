import { logger } from "../../middleware/logger.js";

/** Name of the environment variable that caps how many runs the whole
 * instance may run at once, on top of each agent's own `maxConcurrentRuns`.
 * Unset, empty, or invalid keeps the per-agent limit as the only cap. */
export const GLOBAL_MAX_CONCURRENT_RUNS_ENV = "PAPERCLIP_MAX_CONCURRENT_RUNS_GLOBAL";

/** Upper bound for the instance cap. It only guards against absurd values
 * (`::int` SQL parameters); a cap at or above this never limits in practice. */
export const GLOBAL_MAX_CONCURRENT_RUNS_CEILING = 10_000;

type RuntimeEnv = Record<string, string | undefined>;

const warnedRawValues = new Set<string>();

/** Reads the instance-wide run cap. Returns `null` when the variable is unset,
 * empty, or not a positive integer; an invalid value logs one warning per
 * distinct raw value so a per-claim read does not flood the log. */
export function readGlobalMaxConcurrentRuns(env: RuntimeEnv = process.env as RuntimeEnv): number | null {
  const raw = env[GLOBAL_MAX_CONCURRENT_RUNS_ENV]?.trim();
  if (!raw) return null;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    if (!warnedRawValues.has(raw)) {
      warnedRawValues.add(raw);
      logger.warn({ [GLOBAL_MAX_CONCURRENT_RUNS_ENV]: raw },
        `${GLOBAL_MAX_CONCURRENT_RUNS_ENV} is not a positive integer; ignoring it (per-agent run limit only)`);
    }
    return null;
  }
  return Math.min(Number(raw), GLOBAL_MAX_CONCURRENT_RUNS_CEILING);
}
