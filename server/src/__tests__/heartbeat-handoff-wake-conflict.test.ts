import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agentWakeupRequests,
  agents,
  companies,
  costEvents,
  createDb,
  heartbeatRuns,
  issues,
  projectWorkspaces,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";

// AF-COST-006 (canatac/paperclip-fleet#1014): when the corrective handoff wake
// of a succeeded run is refused with a 409 (the agent was paused during the
// run, a budget stop, ...), enqueueWakeup has already recorded the request as
// skipped. The refusal must not abort the rest of the run's finalization nor be
// logged as a failed heartbeat execution.

const adapterExecute = vi.hoisted(() => vi.fn());
const enqueueFailure = vi.hoisted(() => ({ next: null as Error | null }));

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({
    type: "hermes_gateway",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  findActiveServerAdapter: () => ({
    type: "hermes_gateway",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  runningProcesses: new Map(),
}));

// Lets a test make the budget check of enqueueWakeup (and only that call)
// throw an error other than a 409.
vi.mock("../services/budgets.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/budgets.js")>();
  return {
    ...actual,
    budgetService: (...args: Parameters<typeof actual.budgetService>) => {
      const service = actual.budgetService(...args);
      return {
        ...service,
        getInvocationBlock: async (...blockArgs: Parameters<typeof service.getInvocationBlock>) => {
          const failure = enqueueFailure.next;
          if (failure && (new Error().stack ?? "").includes("at enqueueWakeup")) {
            enqueueFailure.next = null;
            throw failure;
          }
          return service.getInvocationBlock(...blockArgs);
        },
      };
    },
  };
});

import { logger } from "../middleware/logger.js";
import { heartbeatService } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres handoff conflict tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat successful run handoff refused by a 409", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const projectId = randomUUID();
  const projectWorkspaceId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-handoff-conflict-");
    db = createDb(temporary.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableNativeRunner: false });
    await db.insert(companies).values({
      id: companyId,
      name: "Handoff conflict",
      issuePrefix: "HWC",
      status: "active",
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Handoff", status: "active" });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      isPrimary: true,
    });
  }, 30_000);

  afterEach(() => {
    vi.restoreAllMocks();
    enqueueFailure.next = null;
  });

  afterAll(async () => {
    if (temporary) {
      await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
      await temporary.cleanup();
    }
  });

  // A priced run that reports progress on an in_progress issue, so that its
  // finalization asks for a corrective handoff wake. When pauseDuringRun is
  // set, the agent is paused while the run is in flight (what the end of a
  // sprint does), so enqueueWakeup refuses that wake with a 409. With
  // enqueueFailure, the budget check of that enqueueWakeup throws it instead.
  async function runOnce(opts: { pauseDuringRun: boolean; enqueueFailure?: Error }) {
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: `Agent ${agentId.slice(0, 8)}`,
      adapterType: "hermes_gateway",
      adapterConfig: {},
      status: "idle",
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Hand the work off",
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: agentId,
    });
    adapterExecute.mockImplementationOnce(async () => {
      if (opts.pauseDuringRun) {
        await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
      }
      enqueueFailure.next = opts.enqueueFailure ?? null;
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        provider: "hermes_gateway",
        model: "hermes-test",
        billingType: "api",
        summary: "Implemented the first half of the change.",
        usage: { inputTokens: 12_000, cachedInputTokens: 0, outputTokens: 800 },
        costUsd: 0.42,
        resultJson: {
          run_id: "priced",
          status: "completed",
          cost_source: "adapter_pricing",
          summary: "Implemented the first half of the change.",
        },
        sessionParams: null,
        sessionDisplayId: null,
      };
    });
    const errors = vi.spyOn(logger, "error");
    const warnings = vi.spyOn(logger, "warn");
    const heartbeat = heartbeatService(db);
    const queued = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId, skipIssueComment: true },
    });
    expect(queued).not.toBeNull();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queued!.id));
    const events = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, queued!.id));
    const skippedWakes = await db
      .select({ reason: agentWakeupRequests.reason })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "skipped")));
    const messages = (spy: typeof errors) => spy.mock.calls.map((call) => String(call[1] ?? call[0]));
    return { row: row!, events, skippedWakes, errors: messages(errors), warnings: messages(warnings) };
  }

  it("keeps a succeeded run's finalization going when its handoff wake is refused with a 409", async () => {
    const { row, events, skippedWakes, errors, warnings } = await runOnce({ pauseDuringRun: true });
    expect(row.status).toBe("succeeded");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ costCents: 42, inputTokens: 12_000, outputTokens: 800 });
    // enqueueWakeup refused the handoff wake and recorded it as skipped.
    expect(skippedWakes).toEqual([{ reason: "agent.not_invokable" }]);
    expect(errors).not.toContain("heartbeat execution failed");
    expect(warnings).toContain("successful run handoff wake was refused; the run's finalization goes on");
  }, 30_000);

  it("still reports an error of the handoff wake that is not a 409", async () => {
    const { row, events, errors } = await runOnce({
      pauseDuringRun: false,
      enqueueFailure: new Error("database connection lost"),
    });
    // The failure was thrown by the budget check of the handoff's enqueueWakeup.
    expect(enqueueFailure.next).toBeNull();
    expect(row.status).toBe("succeeded");
    expect(events).toHaveLength(1);
    expect(errors).toContain("heartbeat execution failed");
  }, 30_000);
});
