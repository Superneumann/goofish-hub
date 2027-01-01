/**
 * hub/task-queue.mjs
 * 零依赖 Node.js Hub 任务派发与双模扩展 Worker 调度器
 * - 服务端按 due_at_ms 控节奏（绝不下发 wait_ms 让 MV3 SW 死等）
 * - 预置强 Token 鉴权（/hello 只校验，不反向签发）
 * - 修复：
 *   1) completeTask 强校验 worker_id / lease_id 归属，防止超时迟到旧 Worker 覆盖新任务
 *   2) shade / login_required / timeout / 租约超时 全部向 RiskGuard 核销释放预占 lease，防止白扣 45/天 配额
 *   3) recordVerifyState('waiting') 自动延长服务端租约（默认 300s），避免拖滑块时被误回收
 *   4) 自动裁剪 72h 前或超量的终态任务，防止 tasks.json 无限膨胀
 *   5) 所有写操作经内部 promise chain `_withLock` 串行化，避免并发领活/回传写竞态
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeJsonAtomicSync } from './trends.mjs';

const SHADE_RE = /shade/i;
const HARD_RISK_RE = /(RGV587|FAIL_SYS_USER_VALIDATE|x5sec)/i;
const OFFLINE_MS = 3 * 60 * 1000;
const HOUR_MS = 3600 * 1000;

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str || '')).digest('hex');
}

function safeEqualHex(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/** 服务端人味节拍延迟：70% 6-14s / 20% 15-28s / 10% 45-90s */
export function pickServerDueDelayMs() {
  const r = Math.random();
  if (r < 0.7) return Math.floor(6000 + Math.random() * 8000);
  if (r < 0.9) return Math.floor(15000 + Math.random() * 13000);
  return Math.floor(45000 + Math.random() * 45000);
}

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export class TaskQueue {
  constructor({
    dataDir = path.resolve('hub/data'),
    leaseSec = 90,
    verifyGraceSec = 300,
    maxAttempts = 3,
    maxVerifyMiss = 5,
    shadeEscalationCount = 3,
    finishedRetentionHours = 72,
    maxFinishedTasks = 500,
  } = {}) {
    this.dataDir = dataDir;
    this.leaseSec = leaseSec;
    this.verifyGraceSec = verifyGraceSec;
    this.maxAttempts = maxAttempts;
    this.maxVerifyMiss = maxVerifyMiss;
    this.shadeEscalationCount = shadeEscalationCount;
    this.finishedRetentionHours = finishedRetentionHours;
    this.maxFinishedTasks = maxFinishedTasks;

    fs.mkdirSync(this.dataDir, { recursive: true });
    this.workersPath = path.join(this.dataDir, 'workers.json');
    this.tasksPath = path.join(this.dataDir, 'tasks.json');

    this.workers = this._loadJson(this.workersPath, {});
    this.taskStore = this._loadJson(this.tasksPath, { nextId: 1, tasks: [] });

    this._lock = Promise.resolve();
  }

  _withLock(fn) {
    const run = this._lock.then(
      () => fn(),
      () => fn()
    );
    this._lock = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  _loadJson(filePath, fallback) {
    if (!fs.existsSync(filePath)) return fallback;
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      return fallback;
    }
  }

  _saveWorkers() {
    writeJsonAtomicSync(this.workersPath, this.workers);
  }

  _saveTasks() {
    writeJsonAtomicSync(this.tasksPath, this.taskStore);
  }

  async _reportOutcome(guard, payload) {
    if (guard && typeof guard.reportOutcome === 'function') {
      await guard.reportOutcome(payload);
    }
  }

  async _getCooldownWindows(guard, egressId) {
    if (guard && typeof guard.getCooldownWindows === 'function') {
      const windows = await guard.getCooldownWindows(egressId);
      return Array.isArray(windows) ? windows : [];
    }
    return [];
  }

  _pruneFinishedTasks(nowMs = Date.now()) {
    const cutoffMs = nowMs - this.finishedRetentionHours * HOUR_MS;
    const active = [];
    const finished = [];

    for (const t of this.taskStore.tasks) {
      if (t.state === 'done' || t.state === 'failed' || t.state === 'skipped') {
        const updatedMs = Date.parse(t.updated_at || t.created_at || '') || 0;
        if (updatedMs >= cutoffMs) finished.push({ t, updatedMs });
      } else {
        active.push(t);
      }
    }

    if (finished.length > this.maxFinishedTasks) {
      finished.sort((a, b) => b.updatedMs - a.updatedMs);
      finished.length = this.maxFinishedTasks;
    }

    const nextList = [...active, ...finished.map((x) => x.t)];
    const removed = this.taskStore.tasks.length - nextList.length;
    if (removed > 0) {
      this.taskStore.tasks = nextList;
      this._saveTasks();
    }
    return removed;
  }

  /** 裁剪过期或超量的终态任务，避免 tasks.json 无限膨胀 */
  async pruneFinishedTasks(nowMs = Date.now()) {
    return this._withLock(() => this._pruneFinishedTasks(nowMs));
  }

  /** 管理侧预注册 Worker 与预置强 Token（绝不通过 /hello 下发） */
  async registerWorker({ worker_id, egress_id, account = '', token }) {
    if (!worker_id || !egress_id || !token || String(token).length < 16) {
      throw new Error('INVALID_WORKER_REGISTRATION');
    }
    return this._withLock(() => {
      this.workers[worker_id] = {
        worker_id,
        account: account || worker_id,
        egress_id,
        token_hash: sha256Hex(token),
        version: '',
        last_seen_ms: 0,
        state: 'offline',
        consecutive_shade: 0,
        verify_state: null,
        last_err: null,
        created_at: new Date().toISOString(),
      };
      this._saveWorkers();
      return { worker_id, egress_id, registered: true };
    });
  }

  verifyWorkerToken(workerId, rawToken) {
    if (!workerId || !hasOwn(this.workers, workerId)) return false;
    const w = this.workers[workerId];
    if (!w || !rawToken) return false;
    return safeEqualHex(w.token_hash, sha256Hex(rawToken));
  }

  /** POST /api/worker/hello：仅校验预置 Token 并更新心跳 */
  async recordHello({ worker_id, version = '', nowMs = Date.now() }) {
    if (FORBIDDEN_KEYS.has(worker_id)) return { ok: false, error: 'INVALID_WORKER_ID' };
    return this._withLock(() => {
      if (!worker_id || !hasOwn(this.workers, worker_id)) throw new Error('UNKNOWN_WORKER');
      const w = this.workers[worker_id];
      w.last_seen_ms = nowMs;
      if (version) w.version = version;
      if (w.state === 'offline') w.state = 'idle';
      this._saveWorkers();
      return { ok: true, poll_sec: 30, server_time: new Date(nowMs).toISOString() };
    });
  }

  /** 管理侧恢复因 login_required 进入 expired 状态的 Worker */
  async resetWorkerState(worker_id, nowMs = Date.now()) {
    if (FORBIDDEN_KEYS.has(worker_id)) return { ok: false, error: 'INVALID_WORKER_ID' };
    return this._withLock(() => {
      if (!worker_id || !hasOwn(this.workers, worker_id)) {
        return { ok: false, error: 'UNKNOWN_WORKER' };
      }
      const w = this.workers[worker_id];
      if (w.state !== 'expired') {
        return { ok: false, error: 'WORKER_NOT_EXPIRED', state: w.state };
      }
      w.state = 'idle';
      w.last_err = null;
      w.consecutive_shade = 0;
      w.verify_state = null;
      w.last_seen_ms = nowMs;
      this._saveWorkers();
      return { ok: true, worker_id, state: w.state };
    });
  }

  /** 入队任务（自动跳过 Tier C 停采商品；由服务端写入 due_at_ms 控节奏） */
  async enqueueTask({
    kind,
    ref,
    url,
    want = ['images', 'browse_cnt', 'want_cnt', 'title', 'price', 'desc'],
    dueAtMs = null,
    click_on_sale_tab = false,
    isItemStopped = null,
    nowMs = Date.now(),
  }) {
    return this._withLock(() => {
      if (kind === 'item_detail' && typeof isItemStopped === 'function' && isItemStopped(ref)) {
        return { skipped: true, reason: 'TIER_C_OR_INACTIVE' };
      }
      const id = this.taskStore.nextId;
      this.taskStore.nextId += 1;
      const task = {
        id,
        kind, // 'seller_list' | 'item_detail'
        ref: String(ref),
        url: String(url),
        want,
        click_on_sale_tab: Boolean(click_on_sale_tab),
        state: 'pending', // pending | leased | done | failed | skipped
        worker_id: null,
        lease_id: null,
        lease_until_ms: 0,
        last_worker_id: null,
        last_lease_id: null,
        attempts: 0,
        verify_miss: 0,
        due_at_ms: typeof dueAtMs === 'number' ? dueAtMs : nowMs + pickServerDueDelayMs(),
        result: null,
        err: null,
        created_at: new Date(nowMs).toISOString(),
        updated_at: new Date(nowMs).toISOString(),
      };
      this.taskStore.tasks.push(task);
      this._saveTasks();
      return { skipped: false, task };
    });
  }

  async _sweepExpiredLeases(nowMs = Date.now(), guard = null) {
    let reclaimed = 0;
    let workerChanged = false;
    for (const t of this.taskStore.tasks) {
      if (t.state === 'leased' && t.lease_until_ms > 0 && nowMs > t.lease_until_ms) {
        const expiredWorker = t.worker_id ? this.workers[t.worker_id] : null;
        const expiredLeaseId = t.lease_id;
        const action = t.kind === 'item_detail' ? 'detail' : 'list';

        if (guard && expiredWorker && expiredLeaseId) {
          try {
            await this._reportOutcome(guard, {
              egressId: expiredWorker.egress_id,
              source: 'ext_worker',
              action,
              outcome: 'cancel',
              riskCode: 'LEASE_TIMEOUT',
              leaseId: expiredLeaseId,
            });
          } catch (err) {
            console.warn('[task-queue] sweep release failed:', err?.message || err);
          }
        }
        if (expiredWorker && expiredWorker.state === 'busy') {
          expiredWorker.state = 'idle';
          expiredWorker.verify_state = null;
          workerChanged = true;
        }

        t.attempts += 1;
        t.lease_id = null;
        t.lease_until_ms = 0;
        t.worker_id = null;
        if (t.attempts >= this.maxAttempts) {
          t.state = 'failed';
          t.err = 'lease_timeout_max_attempts';
        } else {
          t.state = 'pending';
          t.due_at_ms = nowMs + pickServerDueDelayMs();
          t.err = 'lease_timeout';
        }
        t.updated_at = new Date(nowMs).toISOString();
        reclaimed += 1;
      }
    }
    if (reclaimed > 0) this._saveTasks();
    if (workerChanged) this._saveWorkers();
    this._pruneFinishedTasks(nowMs);
    return reclaimed;
  }

  /** 回收超时租约任务（异步通知 RiskGuard 释放失效预占 lease） */
  async sweepExpiredLeases(nowMs = Date.now(), guard = null) {
    return this._withLock(() => this._sweepExpiredLeases(nowMs, guard));
  }

  /** GET /api/worker/task：过 RiskGuard 门禁与配额后派活，无活或受阻返回 null (204) */
  async leaseNextTask({ worker_id, guard, isItemStopped = null, nowMs = Date.now() }) {
    return this._withLock(async () => {
      await this._sweepExpiredLeases(nowMs, guard);
      const w = this.workers[worker_id];
      if (!w || w.state === 'expired') return null;

      // 单窗口串行：若该 worker 已有在途任务，不再并发派发
      const busy = this.taskStore.tasks.some((t) => t.state === 'leased' && t.worker_id === worker_id);
      if (busy) return null;

      const candidates = this.taskStore.tasks
        .filter((t) => t.state === 'pending' && t.due_at_ms <= nowMs)
        .sort((a, b) => a.due_at_ms - b.due_at_ms);

      for (const task of candidates) {
        if (task.kind === 'item_detail' && typeof isItemStopped === 'function' && isItemStopped(task.ref)) {
          task.state = 'skipped';
          task.err = 'tier_c_stopped';
          task.updated_at = new Date(nowMs).toISOString();
          this._saveTasks();
          continue;
        }

        const action = task.kind === 'item_detail' ? 'detail' : 'list';
        const permit = await guard.checkPermit({ egressId: w.egress_id, action, reserve: true });
        if (!permit.allowed) {
          const reason = String(permit.reason || '');
          if (
            reason === 'GLOBAL_KILL_SWITCH' ||
            reason === 'PROBE_STALE_OR_MISSING' ||
            reason === 'EGRESS_FAIL_CLOSED_OR_UNISOLATED' ||
            reason === 'OPEN_MANUAL_ACK_REQUIRED' ||
            reason === 'COOLDOWN_ACTIVE'
          ) {
            break;
          }
          continue; // 若 detail 超限，仍允许尝试 list 任务
        }

        task.state = 'leased';
        task.worker_id = worker_id;
        task.lease_id = permit.lease_id;
        task.lease_until_ms = nowMs + this.leaseSec * 1000;
        task.updated_at = new Date(nowMs).toISOString();
        w.state = 'busy';
        w.last_seen_ms = nowMs;

        this._saveTasks();
        this._saveWorkers();

        // 绝不下发 wait_ms，扩展领到立刻开页；透传 ref 便于扩展核对目标报文
        return {
          task_id: task.id,
          lease_id: permit.lease_id,
          kind: task.kind,
          ref: task.ref,
          url: task.url,
          want: task.want,
          lease_sec: this.leaseSec,
          click_on_sale_tab: task.click_on_sale_tab,
        };
      }

      return null;
    });
  }

  /** POST /api/worker/result：租约归属校验 + 幂等回写 + 全路径核销 lease + 轻/重风控分流 */
  async completeTask({
    worker_id,
    task_id,
    lease_id = null,
    ok = false,
    error = null,
    risk = null,
    items = [],
    action = null,
    guard,
    trends = null,
    nowMs = Date.now(),
  }) {
    return this._withLock(async () => {
      const w = worker_id && hasOwn(this.workers, worker_id) ? this.workers[worker_id] : null;
      const task = this.taskStore.tasks.find((t) => t.id === Number(task_id));
      if (!w || !task) return { ok: false, error: 'TASK_OR_WORKER_NOT_FOUND' };

      const effectiveAction = task.kind === 'item_detail' ? 'detail' : 'list';

      // 幂等重放保护：仅当同一 worker 且精确匹配 last_lease_id 时返回 idempotent_replay
      if (task.state === 'done') {
        const sameOwner =
          task.last_worker_id === worker_id &&
          (task.last_lease_id ? lease_id === task.last_lease_id : true);
        if (!sameOwner) {
          return { ok: false, error: 'LEASE_MISMATCH_OR_EXPIRED' };
        }
        w.last_seen_ms = nowMs;
        this._saveWorkers();
        return { ok: true, state: 'done', idempotent_replay: true, ingestStats: null };
      }

      // 强校验在途租约归属：防止超时被回收重派后，迟到旧 Worker 覆盖当前在途任务
      if (
        task.state !== 'leased' ||
        task.worker_id !== worker_id ||
        (task.lease_id && lease_id && task.lease_id !== lease_id) ||
        (task.lease_id && !lease_id)
      ) {
        return { ok: false, error: 'LEASE_MISMATCH_OR_EXPIRED' };
      }

      const activeLeaseId = task.lease_id || lease_id;

      const riskCode = risk?.code || null;
      const isHardRisk = HARD_RISK_RE.test(String(riskCode || '')) || HARD_RISK_RE.test(String(error || ''));
      const isShade = !isHardRisk && (error === 'shade' || SHADE_RE.test(String(riskCode || '')));

      if (!ok) {
        if (isShade) {
          const escalate = w.consecutive_shade + 1 >= this.shadeEscalationCount;
          await this._reportOutcome(guard, {
            egressId: w.egress_id,
            source: 'ext_worker',
            action: effectiveAction,
            outcome: escalate ? 'risk_hit' : 'cancel',
            riskCode: escalate ? 'SHADE_3X_ESCALATED' : 'SHADE_RETRY',
            leaseId: activeLeaseId,
          });
          task.verify_miss += 1;
          if (task.verify_miss >= this.maxVerifyMiss) {
            task.state = 'failed';
            task.err = 'shade_max_verify_miss';
          } else {
            task.state = 'pending';
            task.due_at_ms = nowMs + 60 * 1000;
            task.err = 'shade';
          }
          w.consecutive_shade = escalate ? 0 : w.consecutive_shade + 1;
        } else if (isHardRisk) {
          await this._reportOutcome(guard, {
            egressId: w.egress_id,
            source: 'ext_worker',
            action: effectiveAction,
            outcome: 'risk_hit',
            riskCode: riskCode || 'RGV587',
            leaseId: activeLeaseId,
          });
          w.consecutive_shade = 0;
          task.attempts += 1;
          task.state = task.attempts >= this.maxAttempts ? 'failed' : 'pending';
          task.due_at_ms = nowMs + HOUR_MS;
          task.err = riskCode || error || 'risk_hit';
        } else if (error === 'login_required') {
          await this._reportOutcome(guard, {
            egressId: w.egress_id,
            source: 'ext_worker',
            action: effectiveAction,
            outcome: 'cancel',
            riskCode: 'LOGIN_REQUIRED',
            leaseId: activeLeaseId,
          });
          w.state = 'expired';
          w.last_err = 'login_required';
          task.state = 'pending';
          task.err = 'login_required';
        } else if (error === 'gone') {
          if (trends && task.kind === 'item_detail') {
            const cooldownWindows = await this._getCooldownWindows(guard, w.egress_id);
            await trends.ingestSnapshots({
              egressId: w.egress_id,
              source: 'ext_worker',
              action: 'detail',
              items: [{ item_id: task.ref, status: 'delisted', ts: nowMs }],
              cooldownWindows,
              nowMs,
            });
          }
          await this._reportOutcome(guard, {
            egressId: w.egress_id,
            source: 'ext_worker',
            action: effectiveAction,
            outcome: 'cancel',
            riskCode: 'ITEM_GONE',
            leaseId: activeLeaseId,
          });
          task.state = 'done';
          task.last_worker_id = worker_id;
          task.last_lease_id = activeLeaseId;
          task.err = 'gone';
        } else {
          await this._reportOutcome(guard, {
            egressId: w.egress_id,
            source: 'ext_worker',
            action: effectiveAction,
            outcome: 'cancel',
            riskCode: String(error || 'TIMEOUT').toUpperCase(),
            leaseId: activeLeaseId,
          });
          task.attempts += 1;
          task.state = task.attempts >= this.maxAttempts ? 'failed' : 'pending';
          task.due_at_ms = nowMs + pickServerDueDelayMs();
          task.err = error || 'timeout';
        }

        if (error !== 'login_required') {
          w.state = 'idle';
        }
        w.verify_state = null;
        w.last_seen_ms = nowMs;
        task.lease_id = null;
        task.lease_until_ms = 0;
        task.worker_id = null;
        task.updated_at = new Date(nowMs).toISOString();

        this._saveTasks();
        this._saveWorkers();
        this._pruneFinishedTasks(nowMs);
        return { ok: true, state: task.state, escalated: isHardRisk };
      }

      // 成功路径：先入库趋势（幂等去重）并核销 lease，最后提交 done 落盘，防止失败被幂等重放吞掉
      let ingestStats = null;
      if (trends && Array.isArray(items) && items.length > 0) {
        const cooldownWindows = await this._getCooldownWindows(guard, w.egress_id);
        ingestStats = await trends.ingestSnapshots({
          egressId: w.egress_id,
          source: 'ext_worker',
          action: effectiveAction,
          items,
          cooldownWindows,
          nowMs,
        });
      }

      await this._reportOutcome(guard, {
        egressId: w.egress_id,
        source: 'ext_worker',
        action: effectiveAction,
        outcome: 'success',
        leaseId: activeLeaseId,
      });

      w.state = 'idle';
      w.verify_state = null;
      w.last_seen_ms = nowMs;
      w.consecutive_shade = 0;
      task.state = 'done';
      task.err = null;
      task.last_worker_id = worker_id;
      task.last_lease_id = activeLeaseId;
      task.worker_id = null;
      task.lease_id = null;
      task.lease_until_ms = 0;
      task.result = { count: (items || []).length, updated_at: new Date(nowMs).toISOString() };
      task.updated_at = new Date(nowMs).toISOString();
      this._saveTasks();
      this._saveWorkers();

      this._pruneFinishedTasks(nowMs);
      return { ok: true, state: 'done', idempotent_replay: false, ingestStats };
    });
  }

  /** POST /api/worker/verify：滑块等待态同步延长 RiskGuard 与 TaskQueue 双侧租约（fail-closed，避免单边续租分裂） */
  async recordVerifyState({ worker_id, task_id, state, guard = null, nowMs = Date.now() }) {
    if (FORBIDDEN_KEYS.has(worker_id)) return { ok: false, error: 'INVALID_WORKER_ID' };
    const candidate = await this._withLock(() => {
      if (!worker_id || !hasOwn(this.workers, worker_id)) return { error: 'UNKNOWN_WORKER' };
      const w = this.workers[worker_id];
      if (state !== 'waiting') {
        w.verify_state = { task_id: Number(task_id), state, updated_at: new Date(nowMs).toISOString() };
        w.last_seen_ms = nowMs;
        this._saveWorkers();
        return { done: true, result: { ok: true, verify_state: w.verify_state, lease_until_ms: null } };
      }
      const task = this.taskStore.tasks.find(
        (t) => t.id === Number(task_id) && t.state === 'leased' && t.worker_id === worker_id
      );
      if (!task) {
        return { error: 'LEASE_MISMATCH_OR_EXPIRED' };
      }
      if (!guard || typeof guard.extendLease !== 'function' || !task.lease_id) {
        return { error: 'GUARD_LEASE_EXTEND_FAILED' };
      }
      return {
        done: false,
        egressId: w.egress_id,
        leaseId: task.lease_id,
        extendMs: this.verifyGraceSec * 1000,
      };
    });

    if (candidate.error) return { ok: false, error: candidate.error };
    if (candidate.done) return candidate.result;

    // 先同步延长 RiskGuard 预占租约（锁外执行避免死锁），失败则拒绝单边延长本地租约
    let guardExtended = false;
    try {
      const ext = await guard.extendLease({
        egressId: candidate.egressId,
        leaseId: candidate.leaseId,
        extendMs: candidate.extendMs,
        nowMs,
      });
      if (ext && ext.extended === true) {
        guardExtended = true;
      }
    } catch (err) {
      console.warn('[task-queue] extendLease failed:', err && err.message ? err.message : err);
      guardExtended = false;
    }

    if (!guardExtended) {
      return { ok: false, error: 'GUARD_LEASE_EXTEND_FAILED' };
    }

    return this._withLock(() => {
      if (!worker_id || !hasOwn(this.workers, worker_id)) return { ok: false, error: 'UNKNOWN_WORKER' };
      const w = this.workers[worker_id];
      const task = this.taskStore.tasks.find(
        (t) =>
          t.id === Number(task_id) &&
          t.state === 'leased' &&
          t.worker_id === worker_id &&
          t.lease_id === candidate.leaseId
      );
      if (!task) {
        return { ok: false, error: 'LEASE_MISMATCH_OR_EXPIRED' };
      }
      w.verify_state = { task_id: Number(task_id), state, updated_at: new Date(nowMs).toISOString() };
      w.last_seen_ms = nowMs;
      const extendedUntilMs = Math.max(task.lease_until_ms, nowMs + candidate.extendMs);
      task.lease_until_ms = extendedUntilMs;
      task.updated_at = new Date(nowMs).toISOString();
      this._saveTasks();
      this._saveWorkers();
      return { ok: true, verify_state: w.verify_state, lease_until_ms: extendedUntilMs };
    });
  }

  getWorkersOverview(nowMs = Date.now()) {
    return Object.values(this.workers).map((w) => {
      const online = w.last_seen_ms > 0 && nowMs - w.last_seen_ms <= OFFLINE_MS;
      return {
        worker_id: w.worker_id,
        account: w.account,
        egress_id: w.egress_id,
        version: w.version,
        online,
        effective_state: online ? w.state : 'offline',
        verify_state: w.verify_state,
        last_seen: w.last_seen_ms ? new Date(w.last_seen_ms).toISOString() : null,
      };
    });
  }
}

export function createTaskQueue(opts) {
  return new TaskQueue(opts);
}
