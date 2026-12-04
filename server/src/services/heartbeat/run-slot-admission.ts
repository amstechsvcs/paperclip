import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { maxConcurrentRunsSql } from "./timer-policy.js";
import { readGlobalMaxConcurrentRuns } from "./global-run-cap.js";

export class AgentRunSlotsFull extends Error {
  constructor(readonly agentId: string, readonly running: number, readonly limit: number) {
    super("The agent already runs as many runs at once as it allows.");
    this.name = "AgentRunSlotsFull";
  }
}

/** The instance already runs as many runs at once as `limit` allows. Callers
 * treat it exactly like `AgentRunSlotsFull`: the run stays queued and is not
 * backed off, because the wait is the instance's, not this agent's. */
export class InstanceRunSlotsFull extends AgentRunSlotsFull {
  constructor(running: number, limit: number) {
    super("instance", running, limit);
    this.name = "InstanceRunSlotsFull";
  }
}

type ClaimingRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "retryOfRunId" | "contextSnapshot">;

type AdmissionTransaction = Pick<Db, "select"> & { execute: Db["execute"] };

/** Serializes the final admission step across every agent of the instance so two
 * claims cannot both read the same `running` count under the instance cap. It is
 * always taken after the queue's issue/wake/run/agent locks and released at
 * commit, which is when the new `running` row becomes visible. */
async function lockInstanceRunCap(tx: AdmissionTransaction) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('paperclip:global-run-cap', 0))`);
}

export async function assertAgentRunSlotFree(tx: Pick<Db, "select">, run: ClaimingRun,
  options: { globalCap?: number | null } = {}) {
  const globalCap = options.globalCap === undefined ? readGlobalMaxConcurrentRuns() : options.globalCap;
  if (globalCap !== null) await lockInstanceRunCap(tx as AdmissionTransaction);
  const previousRunId = (run.contextSnapshot as Record<string, unknown> | null)?.previousRunId;
  const replaced = [run.id, run.retryOfRunId, typeof previousRunId === "string" ? previousRunId : null]
    .filter((id): id is string => typeof id === "string" && isUuidLike(id));
  const runningWhere = and(eq(heartbeatRuns.status, "running"), notInArray(heartbeatRuns.id, replaced));
  const [running] = await tx.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.agentId, run.agentId), runningWhere));
  const [agent] = await tx.select({ limit: maxConcurrentRunsSql() }).from(agents)
    .where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  if (!agent) return;
  const count = Number(running?.count ?? 0);
  const limit = Number(agent.limit);
  if (count >= limit) throw new AgentRunSlotsFull(run.agentId, count, limit);
  if (globalCap === null) return;
  // Instance-wide, with no company or agent filter: the cap protects one host,
  // so every company on it shares the same slots.
  const [runningGlobal] = await tx.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns).where(runningWhere);
  const globalCount = Number(runningGlobal?.count ?? 0);
  if (globalCount >= globalCap) throw new InstanceRunSlotsFull(globalCount, globalCap);
}
