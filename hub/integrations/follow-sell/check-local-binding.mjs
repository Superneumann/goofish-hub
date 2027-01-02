/**
 * hub/integrations/follow-sell/check-local-binding.mjs
 * 本机端口绑定只读安全核查工具（核验目标端口仅监听 127.0.0.1 / ::1，绝非 0.0.0.0 或局域网地址）
 */

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SAFE_LOOPBACK_BIND_ADDRS = new Set(["127.0.0.1", "::1"]);

function splitHostPort(endpoint) {
  const trimmed = String(endpoint || "").trim();
  if (!trimmed) return null;

  // IPv6 bracket form: [::]:8600 or [::1]:8600
  const ipv6Match = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed);
  if (ipv6Match) {
    return {
      address: ipv6Match[1].toLowerCase(),
      port: Number(ipv6Match[2]),
    };
  }

  // IPv4 form: 127.0.0.1:8600 or 0.0.0.0:8600
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon <= 0) return null;
  const address = trimmed.slice(0, lastColon).toLowerCase();
  const port = Number(trimmed.slice(lastColon + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { address, port };
}

/**
 * 纯函数解析 Windows `netstat -ano -p TCP`（或同类列表输出）中的监听条目
 */
export function analyzeListeningBindings(rawText, targetPort = 8600) {
  const port = Number(targetPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`INVALID_PORT: ${targetPort}`);
  }

  const lines = String(rawText || "").split(/\r?\n/);
  const bindings = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 4) continue;

    const proto = parts[0].toUpperCase();
    if (proto !== "TCP") continue;

    const state = parts[3].toUpperCase();
    if (state !== "LISTENING" && state !== "LISTEN") continue;

    const local = splitHostPort(parts[1]);
    if (!local || local.port !== port) continue;

    const pid = parts.length >= 5 && /^\d+$/.test(parts[4]) ? Number(parts[4]) : null;
    const isLoopback = SAFE_LOOPBACK_BIND_ADDRS.has(local.address);

    bindings.push({
      address: local.address,
      port: local.port,
      pid,
      loopback: isLoopback,
    });
  }

  const exposedBindings = bindings.filter((b) => !b.loopback);
  let status = "not_listening";
  if (exposedBindings.length > 0) {
    status = "exposed_non_loopback";
  } else if (bindings.length > 0) {
    status = "loopback_only";
  }

  return {
    ok: exposedBindings.length === 0,
    port,
    status,
    bindings,
    exposedBindings,
  };
}

/**
 * 读取本机 TCP 监听表并检查目标端口是否安全（仅回环监听）
 */
export function checkLocalPortBinding({ port = 8600 } = {}) {
  const output = execFileSync("netstat", ["-ano", "-p", "TCP"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
  });
  return analyzeListeningBindings(output, port);
}

function parseCliPort(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if ((argv[i] === "--port" || argv[i] === "-p") && argv[i + 1]) {
      return Number(argv[i + 1]);
    }
  }
  return 8600;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = parseCliPort(process.argv.slice(2));
  try {
    const result = checkLocalPortBinding({ port });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 2;
  } catch (err) {
    console.error(JSON.stringify({ ok: false, port, error: String(err?.message || err) }));
    process.exitCode = 1;
  }
}
