/**
 * hub/probe-daemon.mjs
 * 零依赖双端公网 IP 探活守护脚本：
 * - 修复：
 *   1) 默认切换为国内高可用多源 HTTP 探活列表（主备故障自动降级，避免 api.ipify.org 国内丢包误熔断）
 *   2) 支持连续失败阈值防抖（默认连续 2 次失败才向 Hub 上报 ok:false，单次网络毛刺不误杀）
 *   3) 兼容 JSON / 纯 IP / 中文文本（如 myip.ipip.net）IP 提取，并支持直接导入单测
 */

import http from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';

const HUB_TOKEN = process.env.XY_HUB_TOKEN || process.env.XIANYU_HUB_AGENT_TOKEN || '';
const EGRESS_ID = process.env.XY_EGRESS_ID || 'egress-cellular-01';
const MAX_RESPONSE_BYTES = 64 * 1024;

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function validateHubBase(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) throw new Error('INVALID_HUB_BASE');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('INVALID_HUB_BASE');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('INVALID_HUB_BASE');
  }
  const hostname = String(parsed.hostname || '').toLowerCase();
  if (!LOOPBACK_HOSTNAMES.has(hostname)) {
    throw new Error('INVALID_HUB_BASE');
  }
  return parsed.origin;
}

export function parsePositiveIntEnv(raw, fallback, options = {}) {
  const min = Number.isInteger(options?.min) ? options.min : 1;
  const max = Number.isInteger(options?.max) ? options.max : 86_400_000;
  if (raw === undefined || raw === null) return fallback;
  const text = String(raw).trim();
  if (text === '') return fallback;
  if (!/^\d+$/.test(text)) {
    throw new Error(`INVALID_INT_ENV:${text}`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`OUT_OF_RANGE_INT_ENV:${text}`);
  }
  return value;
}

function readRuntimeConfig() {
  return {
    hubBase: validateHubBase(process.env.XY_HUB_BASE || 'http://127.0.0.1:18780'),
    proxyHost: process.env.XY_PROXY_HOST || '127.0.0.1',
    proxyPort: parsePositiveIntEnv(process.env.XY_PROXY_PORT, 18080, { min: 1, max: 65535 }),
    intervalMs: parsePositiveIntEnv(process.env.XY_PROBE_INTERVAL_MS, 120_000),
    timeoutMs: parsePositiveIntEnv(process.env.XY_PROBE_TIMEOUT_MS, 6000),
    failThreshold: parsePositiveIntEnv(process.env.XY_PROBE_FAIL_THRESHOLD, 2),
  };
}

const DEFAULT_PROBE_URLS = [
  'http://myip.ipip.net',
  'http://ip.3322.net',
  'http://members.3322.org/dyndns/getip',
  'http://api.ipify.org?format=json',
];

export function getProbeUrls() {
  const raw = process.env.XY_IP_PROBE_URLS || process.env.XY_IP_PROBE_URL || '';
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : DEFAULT_PROBE_URLS;
}

const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/;

/** 兼容 JSON ({"ip": "..."}), 纯文本 IP 以及国内探活页（如 "当前 IP：1.2.3.4 来自于..."） */
export function extractIp(body) {
  const trimmed = String(body || '').trim();
  if (!trimmed) return null;
  try {
    const json = JSON.parse(trimmed);
    const candidate = json?.ip || json?.origin || json?.query;
    if (typeof candidate === 'string') {
      const m = candidate.match(IPV4_RE);
      if (m) return m[0];
      if (/^[0-9a-fA-F:]+$/.test(candidate.trim())) return candidate.trim();
    }
  } catch {
    // 非 JSON 走正则提取
  }
  const m = trimmed.match(IPV4_RE);
  if (m) return m[0];
  if (/^[0-9a-fA-F:]+$/.test(trimmed)) return trimmed;
  return null;
}

/** 本机直连探测单 URL 公网 IP */
function probeDirectOnce(targetUrl) {
  return new Promise((resolve) => {
    const { timeoutMs } = readRuntimeConfig();
    const u = new URL(targetUrl);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get(u, { timeout: timeoutMs }, (res) => {
      let data = '';
      let bytes = 0;
      let overflow = false;
      res.on('data', (c) => {
        bytes += Buffer.byteLength(c);
        if (bytes > MAX_RESPONSE_BYTES) {
          overflow = true;
          req.destroy();
          resolve({ ok: false, public_ip: null, source: targetUrl });
          return;
        }
        data += c;
      });
      res.on('end', () => {
        if (overflow) return;
        const ip = res.statusCode === 200 ? extractIp(data) : null;
        resolve({ ok: Boolean(ip), public_ip: ip, source: targetUrl });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, public_ip: null, source: targetUrl });
    });
    req.on('error', () => resolve({ ok: false, public_ip: null, source: targetUrl }));
  });
}

/** 经 HTTP 正向代理（如 adb forward 127.0.0.1:18080）探测单 URL 公网 IP */
function probeViaHttpProxyOnce(targetUrl) {
  return new Promise((resolve) => {
    const { proxyHost, proxyPort, timeoutMs } = readRuntimeConfig();
    const u = new URL(targetUrl);
    if (u.protocol !== 'http:') {
      return resolve({ ok: false, public_ip: null, source: targetUrl, error: 'HTTP_PROXY_PROBE_REQUIRES_HTTP_URL' });
    }
    const req = http.request(
      {
        host: proxyHost,
        port: proxyPort,
        method: 'GET',
        path: targetUrl,
        headers: { Host: u.host },
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        let bytes = 0;
        let overflow = false;
        res.on('data', (c) => {
          bytes += Buffer.byteLength(c);
          if (bytes > MAX_RESPONSE_BYTES) {
            overflow = true;
            req.destroy();
            resolve({ ok: false, public_ip: null, source: targetUrl });
            return;
          }
          data += c;
        });
        res.on('end', () => {
          if (overflow) return;
          const ip = res.statusCode === 200 ? extractIp(data) : null;
          resolve({ ok: Boolean(ip), public_ip: ip, source: targetUrl });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, public_ip: null, source: targetUrl });
    });
    req.on('error', () => resolve({ ok: false, public_ip: null, source: targetUrl }));
    req.end();
  });
}

/** 多源顺序降级探活：任一探活源成功即刻返回 */
export async function probeWithFallback(urls, probeFn) {
  for (const url of urls) {
    try {
      const res = await probeFn(url);
      if (res && res.ok && res.public_ip) return res;
    } catch {
      // 单源异常不阻断后续源降级
    }
  }
  return { ok: false, public_ip: null, source: null };
}

async function postHub(pathname, payload) {
  const { hubBase } = readRuntimeConfig();
  const res = await fetch(`${hubBase}${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Token': HUB_TOKEN,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`Hub ${pathname} failed with HTTP ${res.status}`);
  }
  return res.json();
}

const failStreak = { host: 0, egress: 0 };

export async function runOnce({
  urls = getProbeUrls(),
  directProbe = probeDirectOnce,
  proxyProbe = probeViaHttpProxyOnce,
  post = postHub,
  failThreshold = readRuntimeConfig().failThreshold,
  streak = failStreak,
} = {}) {
  const ts = new Date().toISOString();

  let hostRes = { ok: false, public_ip: null, source: null };
  try {
    hostRes = await probeWithFallback(urls, directProbe);
  } catch (err) {
    console.error('[probe-daemon] host probe failed:', err?.message || err);
  }
  try {
    if (hostRes && hostRes.ok) {
      streak.host = 0;
      await post('/api/guard/probe/host', { ok: true, public_ip: hostRes.public_ip });
    } else {
      streak.host += 1;
      if (streak.host >= failThreshold) {
        await post('/api/guard/probe/host', { ok: false, public_ip: null });
      }
    }
  } catch (err) {
    console.error('[probe-daemon] host report failed:', err?.message || err);
  }

  let egressRes = { ok: false, public_ip: null, source: null };
  try {
    egressRes = await probeWithFallback(urls, proxyProbe);
  } catch (err) {
    console.error('[probe-daemon] egress probe failed:', err?.message || err);
  }
  try {
    if (egressRes && egressRes.ok) {
      streak.egress = 0;
      await post('/api/guard/probe/egress', {
        egress_id: EGRESS_ID,
        ok: true,
        public_ip: egressRes.public_ip,
        meta: { label: '手机蜂窝代理 (adb forward)', type: 'cellular_cgnat', bound_role: 'monitor_only' },
      });
    } else {
      streak.egress += 1;
      if (streak.egress >= failThreshold) {
        await post('/api/guard/probe/egress', {
          egress_id: EGRESS_ID,
          ok: false,
          public_ip: null,
          meta: { label: '手机蜂窝代理 (adb forward)', type: 'cellular_cgnat', bound_role: 'monitor_only' },
        });
      }
    }
  } catch (err) {
    console.error('[probe-daemon] egress report failed:', err?.message || err);
  }

  console.log(
    `[probe-daemon] ${ts} host=${hostRes?.ok ? `OK(${hostRes.source})` : `FAIL(${streak.host}/${failThreshold})`} ` +
      `egress(${EGRESS_ID})=${egressRes?.ok ? `OK(${egressRes.source})` : `FAIL(${streak.egress}/${failThreshold})`}`
  );
  return { hostRes, egressRes, streak: { ...streak } };
}

async function main() {
  if (!HUB_TOKEN || HUB_TOKEN.length < 16) {
    console.error('[probe-daemon] 拒绝启动：请通过环境变量 XY_HUB_TOKEN 设置至少 16 位密钥');
    process.exit(1);
  }
  let cfg;
  try {
    cfg = readRuntimeConfig();
  } catch (err) {
    console.error('[probe-daemon] 配置校验失败:', err?.message || err);
    process.exit(1);
  }
  console.log(
    `[probe-daemon] started | hub=${cfg.hubBase} | proxy=${cfg.proxyHost}:${cfg.proxyPort} | interval=${cfg.intervalMs}ms | failThreshold=${cfg.failThreshold} | urls=${getProbeUrls().join(',')}`
  );
  const safeRun = () =>
    runOnce().catch((err) => {
      console.error('[probe-daemon] error:', err?.message || err);
    });
  await safeRun();
  setInterval(safeRun, cfg.intervalMs);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}