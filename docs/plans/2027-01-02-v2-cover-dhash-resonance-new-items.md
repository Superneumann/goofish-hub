# 闲鱼中枢 v2 `cover_dhash` 图像共振底座 + `new_items` 只读回流施工计划

状态：已完成

## 协作纪律

每次会话仅领取 `1--2` 个子任务，完成后 `/new` 清空上下文；严禁越权改其他模块；验证通过后勾选 `[x]`；同一报错连续改 `2` 次未过立即停止并回流主控。

- **零外部依赖**：纯 Node.js 24+ ESM 实现，严禁新增任何 `npm` 第三方包或修改 `package.json`。
- **单仓与解耦边界**：`new_items` 读取逻辑严格收口在 `hub/integrations/follow-sell/` 内；`hub/src/` 零引用 `:8600` 或 `follow_sell.sqlite3`。
- **旧库平滑兼容**：已存在的 `snapshots.sqlite` 启动时必须通过 `PRAGMA table_info(...)` 检测并在缺列时执行幂等 `ALTER TABLE ... ADD COLUMN cover_dhash TEXT DEFAULT NULL`，严禁因缺列报错或要求删库重建。
- **零破坏既有 312 项测试与冻结契约**：严禁删改或放宽既有断言；`getDedupeState(itemId)` 严格保持既有 6 字段摘要（`first_seen_at / last_list_at / last_detail_at / last_status / last_price / approx_capped`），不额外增加字段导致 `assert.deepEqual` 破坏；直调 `snapshotStore.appendBatch` 的既有 8 位测试夹具（如 `"ff00aa11"` / `"a1b2c3d4"`）须保持兼容透传。
- 本计划所有 `[DS-Flash]` 任务严格在项目目录内执行，严禁访问仓库外目录，测试仅使用 `os.tmpdir()` 临时目录。

---

## Module 1 [Wave 1]：64 位 dHash 纯函数与图像共振配置项

本模块 2 个任务的文件集严格零交集，可并行执行。

- [x] **Task 1.1** [DS-Flash]：在 `hub/src/text-utils.mjs` 新增并导出 `normalizeDhash(raw)` 与 `hammingDistance64(hexA, hexB)` 零依赖纯函数（wave: 1, files: hub/src/text-utils.mjs, access: read=hub/src/text-utils.mjs|forbid=runtime,solver,web|cwd=.|profile=workspace-edit）
- [x] **Task 1.2** [DS-Flash]：在 `hub/src/config.mjs` 新增 `trends.resonance.imageMaxHamming` 外置配置项（环境变量 `XY_RESONANCE_IMAGE_MAX_HAMMING`，默认 `6`，安全钳制在 `0..16`，非法值回退 `6`）（wave: 1, files: hub/src/config.mjs, access: read=hub/src/config.mjs|forbid=runtime,solver,web|cwd=.|profile=workspace-edit）

### 【涉及文件路径】与【接口契约】

1. `hub/src/text-utils.mjs`（222 行，可全读）：
   - 新增常量 `const DHASH_64_RE = /^[0-9a-f]{16}$/;`。
   - 新增并导出 `normalizeDhash(raw)`：
     - 仅当 `typeof raw === "string"` 时，执行 `raw.trim().toLowerCase()`；
     - 严格匹配 `DHASH_64_RE` 时返回该 16 位小写十六进制字符串；
     - 缺失、空串、非字符串或格式非法（含长度非 16 或含非 hex 字符）一律返回 `null`。
   - 新增并导出 `hammingDistance64(hexA, hexB)`：
     - 分别通过 `normalizeDhash(hexA)` 与 `normalizeDhash(hexB)` 校验，任一返回 `null` 则直接返回 `null`；
     - 使用 `let xor = BigInt("0x" + a) ^ BigInt("0x" + b)`，循环 `while (xor !== 0n) { xor &= xor - 1n; count += 1; }` 计算 popcount，返回整数 `0..64`。
   - 保持本文件既有所有导出函数与行为完全不变。

2. `hub/src/config.mjs`（297 行，可全读）：
   - 新增内部辅助函数 `readClampedInteger(env, keys, fallback, { min = 0, max = 16 } = {})`：
     - 通过 `readString(env, keys, null)` 读取；缺失或空串返回 `fallback`；
     - `const parsed = Number(value);` 若 `!Number.isInteger(parsed)`（如 `"abc"`、`"3.5"`、`"NaN"`、`"Infinity"`）返回 `fallback`；
     - 合法整数执行 `Math.max(min, Math.min(max, parsed))` 钳制（如 `"-3" -> 0`，`"25" -> 16`，`"0" -> 0`，`"16" -> 16`）。
   - 在 `loadHubConfig()` 返回对象的 `trends.resonance` 中新增：
     ```js
     imageMaxHamming: readClampedInteger(source, ["XY_RESONANCE_IMAGE_MAX_HAMMING"], 6, { min: 0, max: 16 }),
     ```
   - 严禁放宽 `solver.baseUrl` loopback 校验或其他已有配置项行为。

### 【单行终端验收命令】

```bash
node --check hub/src/text-utils.mjs hub/src/config.mjs
```

---

## Module 2 [Wave 2]：入库契约与双存储公共状态层 `cover_dhash` 扩展（依赖 Wave 1）

本模块 2 个任务的文件集严格零交集，可并行执行。

- [x] **Task 2.1** [DS-Flash]：更新 `hub/src/ingest-contract.mjs` 的 `cover_dhash` 校验：接入 `normalizeDhash`，缺失/空串/格式非法一律安全归一为 `null` 且绝不整条拒收（wave: 2, files: hub/src/ingest-contract.mjs, depends: Task 1.1, access: read=hub/src/ingest-contract.mjs,hub/src/text-utils.mjs|forbid=runtime,solver,web|cwd=.|profile=workspace-edit）
- [x] **Task 2.2** [DS-Flash]：更新 `hub/src/snapshot-store-common.mjs` 的 `toCanonicalRecord` 与 `computeNextDedupeState`，支持 `cover_dhash` 状态字段并实现防 `null` / 非法值降级覆盖（wave: 2, files: hub/src/snapshot-store-common.mjs, depends: Task 1.1, access: read=hub/src/snapshot-store-common.mjs,hub/src/text-utils.mjs|forbid=runtime,solver,web|cwd=.|profile=workspace-edit）

### 【涉及文件路径】与【接口契约】

1. `hub/src/ingest-contract.mjs`（371 行，可全读）：
   - 从 `./text-utils.mjs` 导入 `normalizeDhash`。
   - 替换原 `validateIngestItem` 中 `cover_dhash` 的拒收分支（约 `220-245` 行）：
     - 调用 `const coverDhash = normalizeDhash(raw.cover_dhash);`；
     - 无论 `raw.cover_dhash` 为缺失、`null`、`""`、非字符串（如数字/对象）或非 16 位 hex 字符串，均**不得**返回 `{ ok: false, reason: "invalid_cover_dhash" }`，而是安全归一为 `null`；
     - 在返回对象 `normalized` 上写入 `cover_dhash: coverDhash`（合法 16 位小写 hex 或 `null`）；
     - 清理未使用的 `MAX_DHASH_LEN` 常量。

2. `hub/src/snapshot-store-common.mjs`（304 行，可全读）：
   - 从 `./text-utils.mjs` 导入 `normalizeDhash`。
   - `toCanonicalRecord(raw)`（约 `102-104` 行）：
     - `const normalizedDhash = normalizeDhash(raw.cover_dhash);`
     - 若 `normalizedDhash !== null`，设 `record.cover_dhash = normalizedDhash`；
     - 否则若 `typeof raw.cover_dhash === "string" && raw.cover_dhash.trim() !== ""`，保留 `record.cover_dhash = raw.cover_dhash.trim()`（确保既有单测直接调 `snapshotStore.appendBatch` 传入 `"ff00aa11"` / `"a1b2c3d4"` 100% 兼容）；
     - 若缺失、`null`、空串或非字符串，不设置 `record.cover_dhash`（保持 `undefined`）。
   - `toPublicDedupeState(state)`（约 `131-141` 行）：**严格保持既有 6 字段不变**（`first_seen_at / last_list_at / last_detail_at / last_status / last_price / approx_capped`），绝不破坏既有 `assert.deepEqual` 契约单测。
   - `computeNextDedupeState(prev, rec)`（约 `210-304` 行）：
     - 计算当前快照的 `recDhash`：若 `typeof rec.cover_dhash === "string" && rec.cover_dhash.trim() !== ""` 则为 `normalizeDhash(rec.cover_dhash) ?? rec.cover_dhash.trim()`，否则为 `null`。
     - 当 `!prev` 时，返回对象增加 `cover_dhash: recDhash`。
     - 当 `prev` 存在时：
       - 初始化 `next.cover_dhash = typeof prev.cover_dhash === "string" && prev.cover_dhash.trim() !== "" ? (normalizeDhash(prev.cover_dhash) ?? prev.cover_dhash.trim()) : null;`
       - **防降级覆盖规则**：
         - 当 `recDhash === null` 时，**保留 `next.cover_dhash` 不变**（严禁被 `null` 覆盖）；
         - 当 `recDhash !== null` 时：记 `recIsValid64 = normalizeDhash(recDhash) !== null`，`prevIsValid64 = normalizeDhash(next.cover_dhash) !== null`；
           - 若 `recIsValid64`：在 `isForwardOrSame || !prevIsValid64` 时更新 `next.cover_dhash = recDhash`；
           - 若 `!recIsValid64`：仅在 `!next.cover_dhash` 时补全 `next.cover_dhash = recDhash`（绝不用非 64 位字符串覆盖已有合法 64 位 dHash）。

### 【单行终端验收命令】

```bash
node --check hub/src/ingest-contract.mjs hub/src/snapshot-store-common.mjs
```

---

## Module 3 [Wave 3]：双存储后端迁移、v2 图像共振双通道与 `new_items` 回流（依赖 Wave 1/2）

本模块 3 个任务的文件集严格零交集，可并行执行。

- [x] **Task 3.1** [DS-Flash]：升级 `FileSnapshotStore`、`SqliteSnapshotStore` 及单向迁移脚本，实现 `item_states.cover_dhash` 持久化、SQLite 旧库 `PRAGMA table_info` 幂等 `ALTER TABLE` 升级与 `getSellerItems` 兜底透传（wave: 3, files: hub/src/snapshot-store.mjs, hub/src/snapshot-store-sqlite.mjs, scripts/migrate-snapshots-to-sqlite.mjs, depends: Task 2.2, access: read=hub/src/snapshot-store.mjs,hub/src/snapshot-store-sqlite.mjs,hub/src/snapshot-store-common.mjs,hub/src/text-utils.mjs,scripts/migrate-snapshots-to-sqlite.mjs|forbid=runtime,solver,web|cwd=.|profile=workspace-edit）
- [x] **Task 3.2** [DS-Flash]：升级 `hub/src/services/trends.mjs` 的 48h 弱共振引擎为 v2 文本+图像双通道，输出 `match_mode` 与 `min_hamming` 并兼容空标题带 `cover_dhash` 商品（wave: 3, files: hub/src/services/trends.mjs, depends: Task 1.1, Task 1.2, access: read=hub/src/services/trends.mjs,hub/src/text-utils.mjs,hub/src/config.mjs|forbid=runtime,solver,web|cwd=.|profile=workspace-edit）
- [x] **Task 3.3** [DS-Flash]：升级 `hub/integrations/follow-sell/upstream-puller.mjs`，在同一轮只读短连接内增加 `new_items` 独立游标回流通道（wave: 3, files: hub/integrations/follow-sell/upstream-puller.mjs, depends: Task 1.1, access: read=hub/integrations/follow-sell/upstream-puller.mjs,hub/integrations/follow-sell/state-store.mjs,hub/src/text-utils.mjs|forbid=runtime,solver,web|cwd=.|profile=workspace-edit）

### 【涉及文件路径】与【接口契约】

1. `hub/src/snapshot-store.mjs`（514 行，局部读取锚点：`125-255`、`345-420`）：
   - 从 `./text-utils.mjs` 导入 `normalizeDhash`。
   - `persistStateSync()`：`itemsObj[itemId]` 增加 `cover_dhash: st.cover_dhash ?? null`。
   - `hydrateFromDisk()`：
     - 读取 `snapshot-state.json` 时恢复 `cover_dhash: typeof st.cover_dhash === "string" && st.cover_dhash.trim() !== "" ? (normalizeDhash(st.cover_dhash) ?? st.cover_dhash.trim()) : null`；
     - 回放 NDJSON 崩溃恢复分支中增加 `const missingDhash = !existing.cover_dhash && Boolean(rec.cover_dhash);`，满足 `newerThanState || earlierFirstSeen || missingDhash` 时调用 `updateDedupeStateInMemory(rec)`。
   - `getSellerItems()`：
     - 窗口内快照扫描完后，若 `latestCoverDhash === null`，回退使用 `state && typeof state.cover_dhash === "string" && state.cover_dhash !== "" ? state.cover_dhash : null`，使防 `null` 覆盖后的 `cover_dhash` 在跨窗口/最新点为 `null` 时仍稳定返回。

2. `hub/src/snapshot-store-sqlite.mjs`（632 行，局部读取锚点：`70-165`、`190-335`、`400-480`、`500-585`）：
   - 将 `SCHEMA_VERSION` 设为 `2`。
   - `rowToState(row)`：补充 `cover_dhash: typeof row.cover_dhash === "string" && row.cover_dhash !== "" ? row.cover_dhash : null`。
   - `initSchema(db)`：
     - `snapshots` 建表列定义 `cover_dhash TEXT DEFAULT NULL`；
     - `item_states` 建表列定义新增 `cover_dhash TEXT DEFAULT NULL`；
     - 新增幂等补列函数 `ensureColumn(db, tableName, columnName, columnDef)`：执行 `PRAGMA table_info("${tableName}")`，若结果中不存在 `columnName` 则执行 `ALTER TABLE "${tableName}" ADD COLUMN "${columnName}" ${columnDef}`；对 `"snapshots"` 与 `"item_states"` 均检查并补齐 `cover_dhash` 列，确保已存在的旧库平滑升级且不报错。
   - `#stmtGetState`：`SELECT` 列增加 `cover_dhash`。
   - `#stmtUpsertState`：`INSERT` 列与占位符增加 `cover_dhash`，`ON CONFLICT(item_id) DO UPDATE SET` 增加 `cover_dhash = COALESCE(excluded.cover_dhash, item_states.cover_dhash)`（SQL 层双保险防 `null` 覆盖），并在 `#appendBatch` 调用 `#stmtUpsertState.run(...)` 时传入 `st.cover_dhash ?? null`。
   - `#stmtGetSellerSnapshots`：`SELECT` 增加 `st.cover_dhash AS st_cover_dhash`。
   - `#getSellerItems`：当 `acc.latestCoverDhash === null` 时回退使用 `hasState && typeof latest.st_cover_dhash === "string" && latest.st_cover_dhash !== "" ? latest.st_cover_dhash : null`。

3. `scripts/migrate-snapshots-to-sqlite.mjs`（326 行，可全读）：
   - `mergeLegacyItemStates()` 的 `INSERT INTO item_states` 与 `ON CONFLICT` 增加 `cover_dhash`（冲突时 `COALESCE(item_states.cover_dhash, excluded.cover_dhash)`），读取 `st.cover_dhash` 字符串非空值或 `null` 透传。

4. `hub/src/services/trends.mjs`（1700 行，局部读取锚点：`15-25`、`95-106`、`780-955`、`975-995`）：
   - 顶部从 `../text-utils.mjs` 补充导入 `normalizeDhash`、`hammingDistance64`。
   - `TREND_DEFAULTS.resonance` 新增 `imageMaxHamming: 6`。
   - `computeResonanceClusters(...)`：
     - 解析 `imageMaxHamming`：`Number.isInteger(cfg.imageMaxHamming) ? Math.max(0, Math.min(16, cfg.imageMaxHamming)) : 6`；
     - 保留所有既有强过滤门禁：仅 `enabledOnly: true` 且 `isNum(seller.baseline_seeded_at)` 的明星店、同 `category`、48h 窗口（`0 <= nowMs - first_seen_at <= windowMs`）、排除 `first_seen_at <= seller.baseline_seeded_at` 存量老品、排除 `dismissed`/`tier === 'C'`、排除非在售状态、要求 `price > 0`；
     - **防空标题漏网**：提取 `tokens = extractResonanceTokens(title, stopWords)` 与 `normalizedDhash = normalizeDhash(item.cover_dhash)`；仅当 `tokens.size === 0 && normalizedDhash === null` 时才 `continue` 跳过（空标题或壳页标题但具备合法 16 位 `cover_dhash` 的商品允许入池）；
     - 建图边判定（仅不同 `seller_id` 且对称价差 `Math.abs(a.price - b.price) / maxP <= priceDiffMax`）：
       - `const sim = a.tokens.size > 0 && b.tokens.size > 0 ? jaccardSimilarity(a.tokens, b.tokens) : 0;`
       - `const textMatched = sim >= jaccardMin;`
       - `const dist = a.normalized_dhash !== null && b.normalized_dhash !== null ? hammingDistance64(a.normalized_dhash, b.normalized_dhash) : null;`
       - `const imageMatched = dist !== null && dist <= imageMaxHamming;`
       - 仅当 `textMatched || imageMatched` 时建无向边 `{ to, sim, dist, textMatched, imageMatched }`；
     - BFS 连通分量聚合：
       - 追踪 `maxJaccard`、`hasTextEdge`、`hasImageEdge`、`minHamming`（仅统计 `edge.imageMatched && edge.dist !== null` 边的最小距离；无图像命中边时 `minHamming = null`）；
       - `match_mode`：`hasTextEdge && hasImageEdge ? 'both' : hasImageEdge ? 'image' : 'text'`；
       - 簇对象在完全保留所有既有字段的基础上新增 `match_mode` 与 `min_hamming`；
       - `items` 列表保留 `cover_dhash: m.cover_dhash ?? null`（向后兼容既有测试）。
     - 簇排序在既有 `seller_count` -> `max_jaccard` -> `item_count` 基础上保持兼容（当 `max_jaccard` 相等且均有 `min_hamming` 时，较小 `min_hamming` 排前）。

5. `hub/integrations/follow-sell/upstream-puller.mjs`（695 行，局部读取锚点：`15-70`、`120-265`、`295-365`、`440-695`）：
   - 从 `../../src/text-utils.mjs` 补充导入 `normalizeDhash`。
   - 新增并导出常量 `REQUIRED_NEW_ITEMS_COLUMNS`：
     `Object.freeze(["id", "item_id", "seller_id", "title", "price", "item_status", "want_cnt", "browse_cnt", "fingerprint", "created_at", "updated_at", "alive"])`。
   - 新增白名单固定只读 SQL `SELECT_NEW_ITEMS_SQL`：
     `SELECT id, item_id, seller_id, title, price, item_status, want_cnt, browse_cnt, fingerprint, created_at, updated_at, alive FROM new_items WHERE id > ? ORDER BY id ASC LIMIT ?`（严禁动态拼接表名，严禁触碰 `accounts` / `workers` / `proxies` / `app_config`）。
   - 新增辅助函数 `toPositiveIntOrNull(raw)`：先调 `toOptionalNonNegInt(raw)`，仅当 `n !== null && n > 0` 返回 `n`，否则返回 `null`（防 `new_items` 默认 `0` 污染中位数基线；原 `hot_snapshots` 的 `mapUpstreamSnapshotRow` 仍保持 `toOptionalNonNegInt` 保留 `0`）。
   - 新增并导出 `mapUpstreamNewItemRow(row)`：
     - 缺有效 `item_id` 返回 `{ ok: false, reason: "missing_item_id" }`；
     - `captured_at` 优先取 `parseChinaTimestampMs(row.updated_at)`，为空或非法时回退 `parseChinaTimestampMs(row.created_at)`；两者均无效返回 `{ ok: false, reason: "invalid_captured_at", item_id }`；
     - `seller_id` 非空时：`source_kind: "seller_list"` 且携带 `seller_id`；缺 `seller_id` 或空串时：回退 `source_kind: "item_detail"` 且省略 `seller_id`；
     - `price`: `toPositiveFinitePrice(row.price)`（`> 0 ? price : null`）；
     - `want_cnt` / `browse_cnt`: `toPositiveIntOrNull(...)`；
     - `title`: `trim().slice(0, MAX_TITLE_LEN)` 且经 `!isShellPageTitle(rawTitle)` 过滤，命中壳页则省略 `title`；
     - `status`: `normalizeUpstreamStatus(row.alive, row.item_status)`（`alive === 0 -> "off"`，否则 `item_status === 0 -> "onsale"`，其余 `"unknown"`）；
     - `cover_dhash`: `normalizeDhash(row.fingerprint)` 非 `null` 时透传 `item.cover_dhash = coverDhash`。
   - 新增 `validateNewItemsSchema(db)`：
     - 执行 `PRAGMA table_info("new_items")`；
     - 若返回空数组（源库无 `new_items` 表），返回 `{ exists: false, ok: true, missing: [] }`；
     - 若表存在，检查 `REQUIRED_NEW_ITEMS_COLUMNS` 缺失项；有缺失返回 `{ exists: true, ok: false, missing }`，否则 `{ exists: true, ok: true, missing: [] }`。
   - 扩展 `loadCursorState(filePath)` 与 `persistCursor(patch)`：
     - 默认状态 `{ last_snap_id: 0, last_new_item_id: 0, last_synced_at: null }`；
     - 旧 `cursor.json` 缺少 `last_new_item_id`（`raw.last_new_item_id === undefined`）时默认 `0`；若存在但不是非负整数，抛 `code = "INVALID_CURSOR_NEW_ITEM_ID"`（Fail-Closed）；原有 `last_snap_id` Fail-Closed 校验逻辑完全不变；
     - `persistCursor(patch)` 合并更新 `last_snap_id` / `last_new_item_id` / `last_synced_at`，先 `writeJsonAtomicSync` 落盘再更新内存 `cursor`。
   - `pullOnce()` 执行流程（严格单次短连接只读查询）：
     - 在同一个 `new DatabaseSync(resolvedSqlitePath, { readOnly: true, timeout: 5000 })` 的 `try ... finally { db.close(); }` 块内：
       1. 校验 `hot_snapshots`/`hot_items` schema（失败则原样 Fail-Closed 返回，含 `last_new_item_id: currentNewItemId`）；
       2. 查询 `rawSnapRows = db.prepare(SELECT_SNAPSHOTS_SQL).all(currentSnapId, batchLimit)`；
       3. 调用 `newItemsSchema = validateNewItemsSchema(db)`；仅当 `newItemsSchema.exists && newItemsSchema.ok` 时查询 `rawNewItemRows = db.prepare(SELECT_NEW_ITEMS_SQL).all(currentNewItemId, batchLimit)`；
     - 关闭数据库连接后，顺序处理两条通道：
       1. `hot_snapshots` 通道：保持与既有实现 100% 一致的去重、映射、全脏批推进游标、发送 `batch_id: "follow-sell-sql-${minId}-${maxId}"`（`source_origin: "follow_sell"`）、HTTP `200 -> persistCursor({ last_snap_id: maxId })`、非 `200` 不推进游标；
       2. `new_items` 通道：
          - 若 `!newItemsSchema.exists`：优雅跳过 `{ ok: true, skipped: true, reason: "table_missing", pulled: 0, forwarded: 0, skipped_invalid: 0, last_new_item_id: currentNewItemId }`，**不影响 `hot_snapshots` 返回结果**；
          - 若 `newItemsSchema.exists && !newItemsSchema.ok`：对 `new_items` 通道记录错误日志并返回 `{ ok: false, skipped: true, reason: "schema_mismatch", error: "schema_mismatch", missing: { new_items: newItemsSchema.missing }, pulled: 0, forwarded: 0, skipped_invalid: 0, last_new_item_id: currentNewItemId }`，绝不推进 `last_new_item_id`；
          - 若有合法行：按 `id` 去重且 `> currentNewItemId`，逐条调用 `mapUpstreamNewItemRow`；若全脏批（0 条可发）则推进 `last_new_item_id` 防死循环；否则再次核查 `guard` 与 `hubClient`，发往 `hubClient.postIngestBatch({ source_origin: "follow_sell", batch_id: "follow-sell-new-items-${minNewId}-${maxNewId}", items: mappedNewItems })`；仅当返回 `status === 200` 时原子调用 `persistCursor({ last_new_item_id: maxNewId })`，非 `200` 绝不推进 `last_new_item_id`；
     - 返回值向下兼容所有既有 `hot_snapshots` 顶层字段（`ok / skipped / status / batch_id / pulled / forwarded / skipped_invalid / last_snap_id / hub_response`），并附加 `last_new_item_id: cursor.last_new_item_id` 与 `new_items: newItemsResult`；当 `snapResult.ok && !newItemsResult.ok` 时，顶层 `ok: false` 并透传 `error: newItemsResult.error`（及若为 HTTP 错误则附 `status: newItemsResult.status`）。
   - `getStatus()` 增加 `last_new_item_id: cursor.last_new_item_id`。

### 【单行终端验收命令】

```bash
node --check hub/src/snapshot-store.mjs hub/src/snapshot-store-sqlite.mjs scripts/migrate-snapshots-to-sqlite.mjs hub/src/services/trends.mjs hub/integrations/follow-sell/upstream-puller.mjs
```

---

## Module 4 [Wave 4]：回归单测补齐（依赖 Wave 3）

本模块 3 个任务的文件集严格零交集，可并行执行。**铁律：严禁修改或删除任何既有 312 项测试用例与断言，仅在文件末尾追加新测试。**

- [x] **Task 4.1** [DS-Flash]：在 `tests/trends-resonance.test.mjs` 追加 `normalizeDhash`/`hammingDistance64`、`XY_RESONANCE_IMAGE_MAX_HAMMING` 钳制与 v2 图像共振全套正反例单测（wave: 4, files: tests/trends-resonance.test.mjs, depends: Task 3.2, access: read=tests/trends-resonance.test.mjs,hub/src/text-utils.mjs,hub/src/config.mjs,hub/src/services/trends.mjs|forbid=runtime,solver,web|cwd=.|profile=workspace-edit）
- [x] **Task 4.2** [DS-Flash]：在 `tests/snapshot-store.contract.test.mjs`、`tests/snapshot-store-sqlite.test.mjs`、`tests/ingest-batch.test.mjs` 追加 `cover_dhash` 归一不拒收、双后端写入与防 `null` 覆盖、旧版无 `cover_dhash` 列 SQLite 平滑 `ALTER TABLE` 升级单测（wave: 4, files: tests/snapshot-store.contract.test.mjs, tests/snapshot-store-sqlite.test.mjs, tests/ingest-batch.test.mjs, depends: Task 2.1, Task 3.1, access: read=tests/snapshot-store.contract.test.mjs,tests/snapshot-store-sqlite.test.mjs,tests/ingest-batch.test.mjs,hub/src/ingest-contract.mjs,hub/src/snapshot-store-sqlite.mjs|forbid=runtime,solver,web|cwd=.|profile=workspace-edit）
- [x] **Task 4.3** [DS-Flash]：在 `hub/integrations/follow-sell/follow-sell-bridge.test.mjs` 追加 `new_items` 独立游标分页回流、`fingerprint -> cover_dhash` 透传、缺 `new_items` 表优雅跳过、缺列 Fail-Closed、默认值 `0` 清洗及 Hub 500 不推进 `last_new_item_id` 单测（wave: 4, files: hub/integrations/follow-sell/follow-sell-bridge.test.mjs, depends: Task 3.3, access: read=hub/integrations/follow-sell/follow-sell-bridge.test.mjs,hub/integrations/follow-sell/upstream-puller.mjs|forbid=runtime,solver,web|cwd=.|profile=workspace-edit）

### 【涉及文件路径】与【接口契约】

1. `tests/trends-resonance.test.mjs`（359 行，可全读）：
   - 追加单测覆盖：
     1. `normalizeDhash`（大写/空白归一化、16 位 hex 合法、非 16 位/非 hex/空串/非字符串返回 `null`）与 `hammingDistance64`（同串 `0`、全反 `64`、边界 `6` 与 `7`、任一非法入参返回 `null`）；
     2. `loadHubConfig` 的 `XY_RESONANCE_IMAGE_MAX_HAMMING`（默认 `6`、`0`、`16`、超界 `25 -> 16`、负数 `-2 -> 0`、非法串 `"abc"` / `"3.5"` -> 回退 `6`）；
     3. v2 图像共振完整正反例：
        - 标题完全不同但 `cover_dhash` 汉明距离 `0` 与 `6` 跨卖家触发，返回 `match_mode: "image"` 且 `min_hamming` 为 `0` / `6`；
        - 汉明距离 `7`（`> 6`）不触发；
        - 同卖家同图（距离 `0`）不触发；
        - 文本 + 图像双命中返回 `match_mode: "both"` 且 `min_hamming` 为实际最小距离；纯文本命中返回 `match_mode: "text"` 且 `min_hamming: null`；
        - 空标题或壳页标题但具备合法 `cover_dhash` 仍可触发 `match_mode: "image"`；
        - 老品基线商品（`first_seen_at <= baseline_seeded_at`）即使同图（距离 `0`）也不触发。

2. `tests/snapshot-store.contract.test.mjs`（488 行）、`tests/snapshot-store-sqlite.test.mjs`（655 行，锚点 `600-655`）、`tests/ingest-batch.test.mjs`（379 行）：
   - `tests/snapshot-store.contract.test.mjs`：在 `BACKENDS` 循环内追加用例，验证双后端写入合法 16 位 `cover_dhash`（含大写空白归一）、后续同品传入 `cover_dhash: null` 或缺失时（含跨窗/重启/前点被 `pruneBefore` 清理后）`getSellerItems` 仍保留原 `cover_dhash` 不被 `null` 降级覆盖。
   - `tests/snapshot-store-sqlite.test.mjs`：追加用例，用原生 `DatabaseSync` 手工创建旧版无 `cover_dhash` 列的 `item_states`（及无 `cover_dhash` 列的 `snapshots`）并写入历史行，再实例化 `createSqliteSnapshotStore({ dbPath })`，验证自动通过 `ALTER TABLE` 补齐 `cover_dhash` 列、历史行完整可读、新写入 `cover_dhash` 与防 `null` 覆盖均生效，且再次打开库幂等不报错。
   - `tests/ingest-batch.test.mjs`：追加用例，验证 `/api/ingest/batch` 传入大写/带空白 16 位 `cover_dhash` 归一为小写入库；传入非法字符串/空串/数字 `cover_dhash` 时**不拒收整条快照**且安全归一为 `null`。

3. `hub/integrations/follow-sell/follow-sell-bridge.test.mjs`（969 行，锚点：`395-430`、`900-969`）：
   - 追加用例覆盖：
     1. 源库仅含 `hot_snapshots`/`hot_items`、无 `new_items` 表时，优雅跳过 `new_items`（`res.new_items.skipped === true`, `reason === "table_missing"`）且不影响 `hot_snapshots` 回流；
     2. 源库 `new_items` 表存在但缺关键列（如缺 `fingerprint`）时，对 `new_items` 执行 Fail-Closed 报错（`schema_mismatch`）且不推进 `last_new_item_id`，同时不破坏 `hot_snapshots`；
     3. `new_items` 独立游标分页回流（`limit=2` 跨页 + 重启从 `cursor.json` 续跑 + 旧 `cursor.json` 无 `last_new_item_id` 向下兼容默认 `0`）、`fingerprint -> cover_dhash` 归一透传（合法大写转小写、非法不传）、`want_cnt=0`/`browse_cnt=0` 清洗为 `null` 而正整数保留、`price<=0` 清洗为 `null`、壳页标题省略、缺 `seller_id` 回退 `source_kind: "item_detail"` 且省略 `seller_id`、`updated_at` 优先否则 `created_at` 按 `+08:00` 解析、`alive=0 -> "off"` / `item_status=0 -> "onsale"` / 其余 `"unknown"`；
     4. Hub 对 `new_items` 批次返回 HTTP `500` 时绝不推进 `last_new_item_id`，恢复 `200` 后原子落盘推进并被真实 Hub `/api/ingest/batch` 接收；
     5. `cursor.json` 中 `last_new_item_id` 为负数/非整数时触发 Fail-Closed（`cursor_read_failed`）且不发包、不覆写磁盘。

### 【单行终端验收命令】

```bash
node --test tests/trends-resonance.test.mjs tests/snapshot-store.contract.test.mjs tests/snapshot-store-sqlite.test.mjs tests/ingest-batch.test.mjs hub/integrations/follow-sell/follow-sell-bridge.test.mjs
```

---

## Module 5 [Wave 5]：收尾审计、全量回归验收与状态归档（依赖 Wave 4）

- [x] **Task 5.1** [Architect]：执行全量定向测试验收（`node --test tests/*.test.mjs hub/integrations/follow-sell/*.test.mjs` 100% 全绿零 skip）、核查解耦红线（`hub/src/` 零引用 `:8600` 或 `follow_sell.sqlite3`）、完成收尾分级审计并将本计划顶部更新为 `状态：已完成`（wave: 5, files: docs/plans/2027-01-02-v2-cover-dhash-resonance-new-items.md, depends: Task 4.1, Task 4.2, Task 4.3, access: read=hub/src,hub/integrations/follow-sell,tests,docs/plans/2027-01-02-v2-cover-dhash-resonance-new-items.md|forbid=runtime,solver,web|cwd=.|profile=workspace-edit）

### 【单行终端验收命令】

```bash
node --test tests/*.test.mjs hub/integrations/follow-sell/*.test.mjs
```
