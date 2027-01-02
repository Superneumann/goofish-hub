import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDotEnvFile } from "./env.mjs";
import { loadHubConfig } from "./config.mjs";
import { createJsonStore } from "./store.mjs";
import { createMonitorAdapter } from "./adapters/monitor-adapter.mjs";
import { createSellerAdapter } from "./adapters/seller-adapter.mjs";
import { createCaptchaSolverAdapter } from "./adapters/captcha-solver-adapter.mjs";
import { createListingAdapter } from "./adapters/listing-adapter.mjs";
import { createHandoffService } from "./services/handoff-service.mjs";
import { createRuntimeStatusService } from "./services/runtime-status.mjs";
import { createOpenAiCompatibleClient } from "./services/llm-client.mjs";
import { createPricingAgentService } from "./services/pricing-agent.mjs";
import { createOpsEnhancer } from "./services/ops-enhancer.mjs";
import { createListingDraftService } from "./services/listing-draft-service.mjs";
import { createRiskGuardService } from "./services/risk-guard.mjs";
import { createTrendsService } from "./services/trends.mjs";
import { createTaskQueue } from "./services/task-queue.mjs";
import { createSnapshotStore } from "./snapshot-store.mjs";
import { createSellerPoolService } from "./seller-pool.mjs";
import { createHubServer } from "./server.mjs";
import { createOpsLogger } from "./ops-logger.mjs";

function log(event, detail) {
  const record = {
    ts: new Date().toISOString(),
    scope: "hub",
    event,
    ...(detail && typeof detail === "object" ? detail : {}),
  };
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

export function buildHub(env) {
  const config = loadHubConfig(env);
  const store = createJsonStore(config.dataDir);
  const opsLogger = createOpsLogger({
    project: "xianyu-hub",
    logDir: path.join(config.dataDir, "logs"),
  });
  const monitorAdapter = createMonitorAdapter({ store, opsLogger });
  const dedupeWindowMs = (Number(config.guard?.dedupeWindowMinutes) || 30) * 60 * 1000;
  const snapshotStore = createSnapshotStore({
    backend: config.storage?.backend ?? "file",
    dataDir: path.join(config.dataDir, "trends"),
    dbPath: config.storage?.sqlitePath,
    dedupeWindowMs,
  });
  const sellerPool = createSellerPoolService({
    dataDir: config.dataDir,
    config: config.selection,
  });
  const trendsService = createTrendsService({
    dataDir: path.join(config.dataDir, "trends"),
    config: {
      storeMedian: config.trends?.storeMedian,
      resonance: config.trends?.resonance,
    },
    indexFlushDebounceMs: config.trends?.indexFlushDebounceMs ?? 0,
    opsLogger,
    snapshotStore,
    sellerPool,
  });
  const taskQueue = createTaskQueue({
    dataDir: config.dataDir,
    snapshotStore,
    sellerPool,
    dedupeWindowMs,
    pacing: config.guard?.pacing,
    quietWindow: config.guard?.quietWindow,
    pollTierConfig: config.guard?.polling,
    dispatchQuota: config.selection?.dispatchQuota,
    sellerListMaxPages: config.selection?.sellerListMaxPages,
  });
  const riskGuard = createRiskGuardService({
    store,
    config,
    dataDir: config.dataDir,
    trendsService,
  });

  const llmClient = createOpenAiCompatibleClient({
    baseUrl: config.llm.baseUrl,
    apiKey: config.llm.apiKey,
    model: config.llm.model,
    timeoutMs: config.llm.timeoutMs,
  });
  const pricingAgent = createPricingAgentService({ config, store, llmClient });
  const opsEnhancer = createOpsEnhancer({
    config,
    store,
    riskGuard,
    defaultEgressId: config.guard.sellerEgressId,
  });

  const sellerAdapter = createSellerAdapter({
    store,
    agentToken: config.agentToken,
    webhookSecret: config.webhookSecret,
    pricingAgent,
    opsEnhancer,
  });
  const handoffService = createHandoffService({ store });

  const captchaSolverAdapter = createCaptchaSolverAdapter({
    baseUrl: config.solver.baseUrl,
    secret: config.solver.secret,
    timeoutMs: config.solver.timeoutMs,
  });
  const listingAdapter = createListingAdapter({
    goofishBin: config.listing.goofishBin,
    livePublishEnabled: config.listing.livePublishEnabled,
    cliTimeoutMs: config.listing.cliTimeoutMs,
    execFileImpl: execFile,
  });
  const listingDraftService = createListingDraftService({
    store,
    listingAdapter,
    handoffService,
    riskGuard,
    defaultEgressId: config.guard.sellerEgressId,
  });

  const runtimeStatus = createRuntimeStatusService({
    config,
    captchaSolverAdapter,
    listingAdapter,
  });


  const hub = createHubServer({
    config,
    store,
    monitorAdapter,
    sellerAdapter,
    handoffService,
    runtimeStatus,
    pricingAgent,
    opsEnhancer,
    captchaSolverAdapter,
    listingDraftService,
    riskGuard,
    trendsService,
    taskQueue,
    snapshotStore,
    sellerPool,
  });
  return { hub, config, listingAdapter, riskGuard, trendsService, taskQueue, snapshotStore, sellerPool, opsLogger };
}

async function main() {
  const dotenvResult = loadDotEnvFile(path.resolve(".env"), process.env, { override: false });
  if (dotenvResult.loaded) {
    log("dotenv_loaded", { appliedCount: dotenvResult.keys.length });
  }
  const { hub, config, listingAdapter, trendsService, snapshotStore, opsLogger } = buildHub(process.env);
  let shuttingDown = false;

  async function shutdown(signal) {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log("shutdown_started", { signal });

    const forceExit = setTimeout(() => {
      log("shutdown_forced", { signal });
      process.exit(1);
    }, 10000);
    forceExit.unref();

    try {
      if (trendsService && typeof trendsService.flushIndexSync === "function") {
        trendsService.flushIndexSync();
      }
      await hub.stop();
      if (snapshotStore && typeof snapshotStore.close === "function") {
        snapshotStore.close();
      }
      if (opsLogger && typeof opsLogger.flush === "function") {
        await opsLogger.flush();
      }
      log("shutdown_completed", { signal });
      process.exit(0);
    } catch (error) {
      try {
        if (snapshotStore && typeof snapshotStore.close === "function") {
          snapshotStore.close();
        }
      } catch {}
      log("shutdown_failed", { signal, message: String(error?.message ?? error) });
      process.exit(1);
    }
  }

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  try {
    const bound = await hub.start();
    log("listening", { host: bound.host, port: bound.port, storageBackend: config.storage?.backend ?? "file" });
    if (config.listing.goofishBin) {
      void listingAdapter.probeCli().catch(() => {});
    }
  } catch (error) {
    try {
      if (snapshotStore && typeof snapshotStore.close === "function") {
        snapshotStore.close();
      }
    } catch {}
    log("listen_failed", { message: String(error?.message ?? error) });
    process.exit(1);
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  main().catch((error) => {
    log("fatal", { message: String(error?.message ?? error) });
    process.exit(1);
  });
}
