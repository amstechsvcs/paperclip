import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { agents, companies, createDb, heartbeatRuns, subscribeDatabaseWork } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import type { CurrentUserRedactionOptions } from "../log-redaction.js";
import { heartbeatService } from "../services/heartbeat.js";
import { createHeartbeatRunPreparation } from "../services/heartbeat/run-preparation.js";
import { createHeartbeatRunState } from "../services/heartbeat/run-state.js";
import { createHeartbeatLifecycle, type HeartbeatLifecycleDependencies } from "../services/heartbeat/run-lifecycle.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { listUndispatchedQueuedRuns } from "../services/queued-run-dispatch-liveness.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));

// Interaction between the two env-gated fork patches (TRA-3286/F1): the
// instance-wide run cap (PAPERCLIP_MAX_CONCURRENT_RUNS_GLOBAL) and the wake it
// emits when a run leaves `running`. A cap-held queued run is invisible to the
// re-drive (`undispatchedQueuedRunPageQuery` withholds it), so its only fuel is
// the freeing wake plus the hint the dispatch worker retains when its pass
// fails. This file proves the interaction the union creates: with the cap on,
// a slow database that fails exactly the freeing pass must not strand the held
// run — the worker keeps the instance hint and dispatches it on the 30 s retry.
// Without the cap, the same seed keeps the pin behavior: the queued run is
// redrive-visible and the transition emits no instance wake.

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_CAP_SLOW_DB_TEST_DATABASE_URL");
const support = external ? { supported: true as const } : await getEmbeddedPostgresTestSupport();

function lifecycleCallbacks(db: Db) {
  const state = createHeartbeatRunState(db);
  return {
    ...state,
    ...createHeartbeatRunPreparation(db),
    getRunStatus: vi.fn(state.getRunStatus),
    issuesSvc: {
      addComment: vi.fn<HeartbeatLifecycleDependencies["issuesSvc"]["addComment"]>(),
      listReviewAttention: vi.fn<HeartbeatLifecycleDependencies["issuesSvc"]["listReviewAttention"]>(),
    },
    recovery: { escalateStrandedAssignedIssue: vi.fn<HeartbeatLifecycleDependencies["recovery"]["escalateStrandedAssignedIssue"]>() },
    companySkills: { completeTestRunForIssue: vi.fn<HeartbeatLifecycleDependencies["companySkills"]["completeTestRunForIssue"]>() },
    budgets: { getInvocationBlock: vi.fn(async () => null) },
    treeControlSvc: { getActivePauseHoldGate: vi.fn(async () => null) },
    enqueueWakeup: vi.fn<HeartbeatLifecycleDependencies["enqueueWakeup"]>(),
    getCurrentUserRedactionOptions: vi.fn(async (): Promise<CurrentUserRedactionOptions> => ({})),
    getAgentInvokability: vi.fn<HeartbeatLifecycleDependencies["getAgentInvokability"]>(async () => ({ invokable: true })),
    emitTerminalAgentTaskRun: vi.fn<HeartbeatLifecycleDependencies["emitTerminalAgentTaskRun"]>(),
    budgetHooks: {},
  } satisfies HeartbeatLifecycleDependencies;
}

describe.skipIf(!support.supported)("instance cap × slow database interaction", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("global-cap-slow-db-");
    db = createDb(external ?? database!.connectionString, { maxConnections: 6, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
  }, 120_000);
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await database?.cleanup(); });
  beforeEach(async () => {
    await db.execute(sql`truncate table companies restart identity cascade`);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers(); });

  async function seedCompany(name: string) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name, issuePrefix: `I${companyId.slice(0, 6)}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "cap-interaction-user" });
    return companyId;
  }
  async function seedAgent(companyId: string, name: string) {
    const [agent] = await db.insert(agents).values({ companyId, name, role: "engineer", status: "idle",
      adapterType: "process",
      adapterConfig: { command: process.execPath, args: ["-e", "console.log('dispatch-proof')"], cwd: process.cwd() },
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true, maxConcurrentRuns: 3 } },
    }).returning();
    return agent!.id;
  }
  async function seedRun(companyId: string, agentId: string, status: "running" | "queued",
    contextSnapshot: Record<string, unknown> = {}) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status, contextSnapshot,
      responsibleUserId: "cap-interaction-user", invocationSource: "automation", triggerDetail: "system",
      runtimeMode: status === "running" ? "legacy" : undefined,
      createdAt: new Date(Date.now() - 20 * 60_000) }).returning();
    return run!.id;
  }
  const statusOf = async (id: string) =>
    (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0];
  /** The slot frees through the real lifecycle transition: under the cap it
   * emits the instance-wide wake (hint "*") inside the same transaction. */
  const finishRun = async (runId: string) =>
    createHeartbeatLifecycle(db, lifecycleCallbacks(db)).setRunStatusIfRunning(runId, "failed", { finishedAt: new Date() });

  /** Makes the next `resumeQueuedRunsAfterDrain` listing read fail: that select
   * is the only one whose projection is exactly `{ agentId }`. It stands in for
   * a slow database at the moment the freeing pass reads the queue. */
  function armSlowDatabase(failures = 1) {
    const realSelect = db.select.bind(db);
    let remaining = failures;
    return vi.spyOn(db, "select").mockImplementation(((...args: unknown[]) => {
      const projection = args[0] as Record<string, unknown> | undefined;
      if (remaining > 0 && projection && Object.keys(projection).length === 1 && "agentId" in projection) {
        remaining -= 1;
        throw new Error("simulated slow database");
      }
      return (realSelect as (...a: unknown[]) => never)(...args);
    }) as typeof db.select);
  }

  it("with the cap on, a queued run another company holds is still dispatched after the freeing pass hits a slow database", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_RUNS_GLOBAL", "1");
    const c1 = await seedCompany("Cap slow freeing");
    const c2 = await seedCompany("Cap slow held");
    const a1 = await seedAgent(c1, "Cap slow running agent");
    const b1 = await seedAgent(c2, "Cap slow queued agent");
    const runningId = await seedRun(c1, a1, "running");
    const queuedId = await seedRun(c2, b1, "queued", { wakeReason: "issue_assigned" });

    // Precondition of the interaction: with the slot occupied, the cap withholds
    // the queued run from the re-drive — it has no redrive of its own.
    expect((await listUndispatchedQueuedRuns(db)).map(run => run.runId)).toEqual([]);

    const errors: unknown[] = [];
    const hints: string[] = [];
    const unsubscribeHints = subscribeDatabaseWork(db, DELIVERY_QUEUES.queuedRunDispatch, (event, eventHints) => {
      if (event === "settled") hints.push(...(eventHints ?? ["(unscoped)"]));
    });
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, canReconcile: () => true,
      onError: error => errors.push(error) });
    const heartbeat = heartbeatService(db);
    const worker = heartbeat.registerRunDispatchWork(coordinator, () => true);
    try {
      await worker.ready;
      await vi.waitFor(() => expect(coordinator.nextWakeAt()).toBeNull(), { timeout: 10_000 });

      const selectSpy = armSlowDatabase();
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });

      const result = await finishRun(runningId);
      expect(result.updated).toBe(true);
      expect(hints).toContain("*");

      // The freed pass wakes, reads the queue, and hits the slow database.
      await vi.advanceTimersByTimeAsync(1_000);
      for (let ticks = 0; ticks < 50 && errors.length === 0; ticks += 1) await vi.advanceTimersByTimeAsync(0);
      expect(errors).toEqual([expect.objectContaining({ message: "simulated slow database" })]);
      expect((await statusOf(queuedId))?.status).toBe("queued");
      const retryAt = coordinator.nextWakeAt();
      expect(retryAt).not.toBeNull();
      expect(retryAt! - Date.now()).toBeLessThanOrEqual(30_000);

      // The database recovers; the test sends nothing further. The retained
      // hint is the only fuel: an empty pass would skip dispatching, and —
      // because the cap withholds this run from the re-drive list — the
      // instance would go quiet with the run stranded forever.
      selectSpy.mockRestore();
      await vi.advanceTimersByTimeAsync(35_000);
      vi.useRealTimers();
      await vi.waitFor(async () => expect((await statusOf(queuedId))?.status).toBe("succeeded"), { timeout: 20_000 });
      expect((await statusOf(queuedId))?.stdoutExcerpt).toContain("dispatch-proof");
      expect(errors).toHaveLength(1);
      // Documented corollary: completing the held run also frees a slot under
      // the cap, so its own terminal transition emits one more instance wake.
      expect(hints.filter(hint => hint === "*")).toHaveLength(2);
      await vi.waitFor(() => expect(coordinator.nextWakeAt()).toBeNull(), { timeout: 10_000 });
    } finally {
      vi.useRealTimers();
      unsubscribeHints();
      await worker.stop();
      await coordinator.stop();
      await heartbeat.drainActiveRunExecutions();
    }
  }, 120_000);

  it("keeps the pin behavior without the cap: the queued run stays redrive-visible and the transition wakes no instance", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_RUNS_GLOBAL", "");
    const c1 = await seedCompany("Cap off freeing");
    const c2 = await seedCompany("Cap off held");
    const a1 = await seedAgent(c1, "Cap off running agent");
    const b1 = await seedAgent(c2, "Cap off queued agent");
    const runningId = await seedRun(c1, a1, "running");
    const queuedId = await seedRun(c2, b1, "queued", { wakeReason: "issue_assigned" });

    // Same seed as the capped case, opposite visibility: without the cap the
    // queued run is listed, so the pin's re-drive network can always recover it.
    expect((await listUndispatchedQueuedRuns(db)).map(run => run.runId)).toEqual([queuedId]);

    const hints: string[] = [];
    const unsubscribeHints = subscribeDatabaseWork(db, DELIVERY_QUEUES.queuedRunDispatch, (event, eventHints) => {
      if (event === "settled") hints.push(...(eventHints ?? ["(unscoped)"]));
    });
    try {
      const result = await finishRun(runningId);
      expect(result.updated).toBe(true);
    } finally {
      unsubscribeHints();
    }
    expect(hints).not.toContain("*");
    expect((await statusOf(queuedId))?.status).toBe("queued");
  });
});
