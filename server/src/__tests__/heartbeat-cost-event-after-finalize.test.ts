import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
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

// AF-COST-004 (canatac/paperclip-fleet#1011): a run that has left the running
// state keeps its cost event when a step after its finalization throws. Before,
// the outer catch saw the run already terminal and returned before the ledger
// write, so a succeeded run lost its cost.

const adapterExecute = vi.hoisted(() => vi.fn());
const settleFailure = vi.hoisted(() => ({ next: null as Error | null }));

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

vi.mock("../services/agent-conversations.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/agent-conversations.js")>();
  return {
    ...actual,
    settleConversationTurn: async (...args: Parameters<typeof actual.settleConversationTurn>) => {
      const failure = settleFailure.next;
      if (failure) {
        settleFailure.next = null;
        throw failure;
      }
      return actual.settleConversationTurn(...args);
    },
  };
});

import { heartbeatService } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres cost event tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function pricedSuccess() {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    provider: "hermes_gateway",
    model: "hermes-test",
    billingType: "api",
    summary: "Hermes run finished.",
    usage: { inputTokens: 12_000, cachedInputTokens: 0, outputTokens: 800 },
    costUsd: 0.42,
    resultJson: { run_id: "priced", status: "completed", cost_source: "adapter_pricing" },
    sessionParams: null,
    sessionDisplayId: null,
  };
}

describeEmbeddedPostgres("heartbeat cost event after finalization", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const projectId = randomUUID();
  const projectWorkspaceId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-cost-event-finalize-");
    db = createDb(temporary.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableNativeRunner: false });
    await db.insert(companies).values({
      id: companyId,
      name: "Cost event",
      issuePrefix: "CEF",
      status: "active",
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Ledger", status: "active" });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      isPrimary: true,
    });
  }, 30_000);

  afterAll(async () => {
    if (temporary) {
      await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
      await temporary.cleanup();
    }
  });

  async function runOnce(failure: Error | null) {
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
      title: "Price the run",
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: agentId,
    });
    adapterExecute.mockImplementationOnce(async () => pricedSuccess());
    settleFailure.next = failure;
    const heartbeat = heartbeatService(db);
    const queued = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId, skipIssueComment: true },
    });
    expect(queued).not.toBeNull();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queued!.id));
    const events = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, queued!.id));
    return { row: row!, events, failureThrown: failure !== null && settleFailure.next === null };
  }

  it("keeps the cost event of a succeeded run when a step after its finalization throws", async () => {
    const { row, events, failureThrown } = await runOnce(new Error("post-finalization step failed"));
    expect(failureThrown).toBe(true);
    expect(row.status).toBe("succeeded");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      costCents: 42,
      inputTokens: 12_000,
      outputTokens: 800,
      model: "hermes-test",
    });
  }, 30_000);

  it("writes exactly one cost event for a succeeded run without error", async () => {
    const { row, events } = await runOnce(null);
    expect(row.status).toBe("succeeded");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ costCents: 42, inputTokens: 12_000, outputTokens: 800 });
  }, 30_000);
});
