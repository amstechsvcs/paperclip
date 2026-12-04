import { randomUUID } from "node:crypto";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { AgentRunSlotsFull, assertAgentRunSlotFree, InstanceRunSlotsFull } from "./run-slot-admission.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RUN_SLOT_ADMISSION_TEST_DATABASE_URL");

/** The per-agent limit with an instance-wide cap layered on top of it. The cap
 * comes from `options.globalCap` so each case states the environment it runs under. */
describe("run slot admission", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("run-slot-admission-");
    db = createDb(external ?? database!.connectionString, { maxConnections: 8, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
  }, 120_000);
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await database?.cleanup(); });

  beforeEach(async () => {
    await db.execute(sql`truncate heartbeat_runs, issues, agents, companies cascade`);
  });

  async function seedAgent(name: string, maxConcurrentRuns = 3) {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: `${name} company`, issuePrefix: `C${companyId.slice(0, 4)}` });
    await db.insert(agents).values({ id: agentId, companyId, name, adapterType: "codex_local",
      runtimeConfig: { heartbeat: { maxConcurrentRuns } } });
    return { companyId, agentId };
  }
  async function seedRun(owner: { companyId: string; agentId: string }, status: "running" | "queued",
    contextSnapshot: Record<string, unknown> = {}) {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({ id, companyId: owner.companyId, agentId: owner.agentId, status, contextSnapshot });
    return id;
  }
  const claimingRun = (owner: { companyId: string; agentId: string }, id: string = randomUUID(), contextSnapshot: Record<string, unknown> = {}) =>
    ({ id, companyId: owner.companyId, agentId: owner.agentId, retryOfRunId: null, contextSnapshot });

  async function admit(run: Parameters<typeof assertAgentRunSlotFree>[1], globalCap: number | null | undefined) {
    return db.transaction(async tx => {
      await assertAgentRunSlotFree(tx, run, { globalCap });
      await tx.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, run.id));
    });
  }

  describe("without the instance cap", () => {
    it("keeps the per-agent limit as the only cap, however many runs other agents have", async () => {
      const a = await seedAgent("A"), b = await seedAgent("B"), c = await seedAgent("C");
      await seedRun(a, "running"); await seedRun(b, "running");
      await seedRun(c, "queued");
      await expect(admit(claimingRun(c), null)).resolves.toBeUndefined();
    });

    it("still refuses the agent's own overflow before looking at the instance", async () => {
      const a = await seedAgent("A", 1);
      await seedRun(a, "running");
      await seedRun(a, "queued");
      const queued = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.status, "queued")))[0]!;
      await expect(admit(claimingRun(a, queued.id), null)).rejects.toBeInstanceOf(AgentRunSlotsFull);
      await expect(admit(claimingRun(a, queued.id), null)).rejects.not.toBeInstanceOf(InstanceRunSlotsFull);
    });

    it("does not count the run it replaces", async () => {
      const a = await seedAgent("A", 1);
      const replaced = await seedRun(a, "running");
      await seedRun(a, "queued");
      const queued = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.status, "queued")))[0]!;
      await expect(admit(claimingRun(a, queued.id, { previousRunId: replaced }), null)).resolves.toBeUndefined();
    });
  });

  describe("with the instance cap", () => {
    it("refuses admission when other agents filled the instance, as the error the queue already handles", async () => {
      const a = await seedAgent("A"), b = await seedAgent("B"), c = await seedAgent("C");
      await seedRun(a, "running"); await seedRun(b, "running");
      await seedRun(c, "queued");
      const error = await admit(claimingRun(c), 2).catch(error => error);
      expect(error).toBeInstanceOf(InstanceRunSlotsFull);
      expect(error).toBeInstanceOf(AgentRunSlotsFull);
      expect(error).toMatchObject({ running: 2, limit: 2, name: "InstanceRunSlotsFull" });
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.status, "running"))).toHaveLength(2);
    });

    it("admits while the instance has room, and counts across companies", async () => {
      const a = await seedAgent("A"), b = await seedAgent("B"), c = await seedAgent("C");
      await seedRun(a, "running"); await seedRun(b, "running");
      await seedRun(c, "queued");
      await expect(admit(claimingRun(c), 3)).resolves.toBeUndefined();
    });

    it("lets concurrent claims from different agents take only the free instance slots", async () => {
      const a = await seedAgent("A"), b = await seedAgent("B");
      const queuedA = await seedRun(a, "queued"), queuedB = await seedRun(b, "queued");
      // Each claim waits, after its admission check and before it commits, for the
      // other to pass its own check too. Without the instance lock both read zero
      // running and both admit; with it the second blocks until the first commits.
      let arrived = 0;
      const bothChecked = () => new Promise<void>(resolve => {
        arrived += 1;
        const started = Date.now();
        const poll = () => (arrived >= 2 || Date.now() - started > 500 ? resolve() : setTimeout(poll, 10));
        poll();
      });
      const claim = (run: ReturnType<typeof claimingRun>) => db.transaction(async tx => {
        await assertAgentRunSlotFree(tx, run, { globalCap: 1 });
        await bothChecked();
        await tx.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, run.id));
      });
      const outcomes = await Promise.allSettled([claim(claimingRun(a, queuedA)), claim(claimingRun(b, queuedB))]);
      expect(outcomes.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
      const [rejected] = outcomes.filter(outcome => outcome.status === "rejected");
      expect(rejected.reason).toBeInstanceOf(InstanceRunSlotsFull);
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.status, "running"))).toHaveLength(1);
    });
  });

  describe("reading the cap from the environment by default", () => {
    afterEach(() => { vi.unstubAllEnvs(); });

    it("applies PAPERCLIP_MAX_CONCURRENT_RUNS_GLOBAL when the caller passes no cap", async () => {
      vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_RUNS_GLOBAL", "2");
      const a = await seedAgent("A"), b = await seedAgent("B"), c = await seedAgent("C");
      await seedRun(a, "running"); await seedRun(b, "running");
      const queued = await seedRun(c, "queued");
      await expect(admit(claimingRun(c, queued), undefined)).rejects.toBeInstanceOf(InstanceRunSlotsFull);
    });

    it("keeps today's behavior when the variable is absent", async () => {
      vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_RUNS_GLOBAL", "");
      const a = await seedAgent("A"), b = await seedAgent("B"), c = await seedAgent("C");
      await seedRun(a, "running"); await seedRun(b, "running");
      const queued = await seedRun(c, "queued");
      await expect(admit(claimingRun(c, queued), undefined)).resolves.toBeUndefined();
    });
  });
});
