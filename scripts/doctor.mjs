import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseDotEnv } from "../hub/src/env.mjs";
import { loadHubConfig } from "../hub/src/config.mjs";

const PROBE_TIMEOUT_MS = 800;

function checkFileExists(rootDir, relativePath) {
  const fullPath = path.resolve(rootDir, relativePath);
  try {
    return fs.statSync(fullPath).isFile();
  } catch {
    return false;
  }
}

function commandExists(cmd) {
  const result = spawnSync(cmd, ["--version"], {
    encoding: "utf8",
    timeout: 3000,
    windowsHide: true,
  });
  if (result.error) {
    return { available: false, version: null };
  }
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim().split(/\r?\n/)[0] || null;
  return { available: result.status === 0, version: output };
}

async function probeHttp(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "GET",
      signal: controller.signal,
      redirect: "manual",
    });
    await response.body?.cancel().catch(() => {});
    return { reachable: response.ok, statusCode: response.status };
  } catch {
    return { reachable: false, statusCode: null };
  } finally {
    clearTimeout(timer);
  }
}

function mergeEnvForInspection(rootDir, baseEnv) {
  const envPath = path.resolve(rootDir, ".env");
  let dotEnvExists = false;
  let dotEnvEntries = {};
  try {
    const raw = fs.readFileSync(envPath, "utf8");
    dotEnvExists = true;
    dotEnvEntries = parseDotEnv(raw);
  } catch (error) {
    if (!error || error.code !== "ENOENT") {
      throw error;
    }
  }

  const effectiveEnv = { ...dotEnvEntries };
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (typeof value === "string" && value.trim() !== "") {
      effectiveEnv[key] = value;
    }
  }

  return { dotEnvExists, dotEnvKeys: Object.keys(dotEnvEntries), effectiveEnv };
}

function checkGitignoreProtectsEnv(rootDir) {
  const gitignorePath = path.resolve(rootDir, ".gitignore");
  try {
    const raw = fs.readFileSync(gitignorePath, "utf8");
    const ignorePatterns = new Set([".env", "/.env", ".env.*", "*.env"]);
    const unignorePatterns = new Set(["!.env", "!/.env"]);
    let ignored = false;
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "" || line.startsWith("#")) {
        continue;
      }
      if (ignorePatterns.has(line)) {
        ignored = true;
      } else if (unignorePatterns.has(line)) {
        ignored = false;
      }
    }
    return ignored;
  } catch {
    return false;
  }
}

export async function runDoctor({
  rootDir = process.cwd(),
  env = process.env,
  probePorts = true,
  commandChecker = commandExists,
  httpProber = probeHttp,
} = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const checks = [];

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  checks.push({
    id: "node_runtime",
    category: "toolchain",
    status: nodeMajor >= 20 ? "ok" : "warn",
    message: `Node.js v${process.versions.node}${nodeMajor >= 20 ? "" : " (recommended >= 20)"}`,
  });

  const uvInfo = commandChecker("uv");
  checks.push({
    id: "uv_runtime",
    category: "toolchain",
    status: uvInfo.available ? "ok" : "warn",
    message: uvInfo.available ? `uv available (${uvInfo.version || "ok"})` : "uv not found in PATH",
  });

  const envIgnored = checkGitignoreProtectsEnv(resolvedRoot);
  checks.push({
    id: "gitignore_env",
    category: "security",
    status: envIgnored ? "ok" : "error",
    message: envIgnored ? ".env is ignored by .gitignore" : ".env is NOT listed in .gitignore",
  });

  const { dotEnvExists, dotEnvKeys, effectiveEnv } = mergeEnvForInspection(resolvedRoot, env);
  checks.push({
    id: "dotenv_file",
    category: "config",
    status: dotEnvExists ? "ok" : "info",
    message: dotEnvExists
      ? `.env found (${dotEnvKeys.length} keys parsed; values redacted)`
      : ".env not created yet (copy .env.example to .env before live onboarding)",
  });

  let hubConfig = null;
  try {
    hubConfig = loadHubConfig(effectiveEnv);
    checks.push({
      id: "hub_config_valid",
      category: "config",
      status: "ok",
      message: `Hub config valid (loopback ${hubConfig.host}:${hubConfig.port})`,
    });
  } catch (error) {
    checks.push({
      id: "hub_config_valid",
      category: "config",
      status: "error",
      message: `Hub config invalid: ${String(error?.message ?? error)}`,
    });
  }

  if (hubConfig) {
    const binPath = hubConfig.listing.goofishBin;
    const lowerBin = binPath.toLowerCase();
    if (binPath && /(?:^|[\\/])goofish-cli(?:\.exe)?$/i.test(lowerBin)) {
      checks.push({
        id: "goofish_bin_mapping",
        category: "config",
        status: "error",
        message: "XY_GOOFISH_BIN points to goofish-cli (MCP server); use goofish.exe instead",
      });
    } else if (binPath) {
      const resolvedBin = path.resolve(resolvedRoot, binPath);
      const exists = fs.existsSync(resolvedBin);
      checks.push({
        id: "goofish_bin_mapping",
        category: "config",
        status: exists ? "ok" : "warn",
        message: exists ? "XY_GOOFISH_BIN configured and file exists" : "XY_GOOFISH_BIN path does not exist",
      });
    } else {
      checks.push({
        id: "goofish_bin_mapping",
        category: "config",
        status: "info",
        message: "XY_GOOFISH_BIN not set (set to ./runtime/native/goofish-cli/.venv/Scripts/goofish.exe in .env)",
      });
    }

    const safeSwitches = {
      pricingEnabled: hubConfig.pricing.enabled,
      rateFollowupEnabled: hubConfig.ops.rateFollowupEnabled,
      rateFollowupDryRun: hubConfig.ops.rateFollowupDryRun,
      livePublishEnabled: hubConfig.listing.livePublishEnabled,
    };
    const anyLiveWrite =
      safeSwitches.livePublishEnabled ||
      (safeSwitches.rateFollowupEnabled && !safeSwitches.rateFollowupDryRun);
    checks.push({
      id: "safety_switches",
      category: "security",
      status: anyLiveWrite ? "warn" : "ok",
      message: anyLiveWrite
        ? "Live write switches enabled (verify real account calibration first)"
        : "Production write switches remain in safe dry-run/off defaults",
      detail: safeSwitches,
    });
  }

  const artifactSpecs = [
    {
      id: "ydisks_installer",
      rel: "runtime/native/ydisks-xianyu-helper/Ydisks-Xianyu-Helper-Setup.exe",
      label: "Ydisks installer (v1.1.1)",
      missingStatus: "warn",
    },
    {
      id: "ydisks_cli",
      rel: "runtime/native/ydisks-xianyu-helper/cli/ydxianyu-cli.exe",
      label: "Ydisks CLI (v1.1.1)",
      missingStatus: "warn",
    },
    {
      id: "monitor_venv",
      rel: "runtime/native/ai-goofish-monitor/.venv/Scripts/python.exe",
      label: "ai-goofish-monitor Python venv",
      missingStatus: "warn",
    },
    {
      id: "goofish_cli_bin",
      rel: "runtime/native/goofish-cli/.venv/Scripts/goofish.exe",
      label: "goofish-cli v0.10.0 binary (goofish.exe)",
      missingStatus: "warn",
    },
    {
      id: "solver_venv",
      rel: "solver/.venv/Scripts/python.exe",
      label: "slider-solver Python venv",
      missingStatus: "warn",
    },
    {
      id: "web_console_dist",
      rel: "web/dist/index.html",
      label: "Web console build (web/dist)",
      missingStatus: "info",
    },
  ];

  for (const spec of artifactSpecs) {
    const ok = checkFileExists(resolvedRoot, spec.rel);
    checks.push({
      id: spec.id,
      category: "runtime",
      status: ok ? "ok" : spec.missingStatus,
      message: ok ? `${spec.label}: ready` : `${spec.label}: not found (${spec.rel})`,
    });
  }

  if (probePorts) {
    const hubPort = hubConfig ? hubConfig.port : 18780;
    const solverBaseUrl = hubConfig ? hubConfig.solver.baseUrl : "http://127.0.0.1:18781";
    const [hubHealth, solverHealth] = await Promise.all([
      httpProber(`http://127.0.0.1:${hubPort}/api/v1/health`),
      httpProber(`${solverBaseUrl}/health`),
    ]);

    checks.push({
      id: "hub_port",
      category: "service",
      status: hubHealth.reachable ? "ok" : "info",
      message: hubHealth.reachable
        ? `Hub listening on 127.0.0.1:${hubPort}`
        : `Hub not currently running on 127.0.0.1:${hubPort}`,
    });
    checks.push({
      id: "solver_port",
      category: "service",
      status: solverHealth.reachable ? "ok" : "info",
      message: solverHealth.reachable
        ? `Solver listening on ${solverBaseUrl}`
        : `Solver not currently running on ${solverBaseUrl}`,
    });
  }

  const summary = {
    ok: checks.filter((item) => item.status === "ok").length,
    info: checks.filter((item) => item.status === "info").length,
    warn: checks.filter((item) => item.status === "warn").length,
    error: checks.filter((item) => item.status === "error").length,
  };

  return {
    ok: summary.error === 0,
    checkedAt: new Date().toISOString(),
    summary,
    checks,
  };
}

function formatTextReport(report) {
  const lines = [
    `xianyu doctor (${report.checkedAt})`,
    `Summary: ok=${report.summary.ok} info=${report.summary.info} warn=${report.summary.warn} error=${report.summary.error}`,
    "",
  ];
  for (const check of report.checks) {
    const badge = check.status.toUpperCase().padEnd(5, " ");
    lines.push(`[${badge}] (${check.category}) ${check.id}: ${check.message}`);
  }
  return `${lines.join("\n")}\n`;
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const args = new Set(process.argv.slice(2));
  const asJson = args.has("--json");
  const noProbe = args.has("--no-probe");
  runDoctor({ probePorts: !noProbe })
    .then((report) => {
      if (asJson) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(formatTextReport(report));
      }
      process.exit(report.ok ? 0 : 1);
    })
    .catch((error) => {
      process.stderr.write(`doctor failed: ${String(error?.message ?? error)}\n`);
      process.exit(1);
    });
}
