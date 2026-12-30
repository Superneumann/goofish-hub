import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createJsonStore } from "../hub/src/store.mjs";
import { createHandoffService } from "../hub/src/services/handoff-service.mjs";

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "xianyu-hub-store-"));
}

function makeHandoff(overrides = {}) {
  return {
    handoff_id: "handoff-1",
    source_project_id: "xianyu",
    target_project_id: "workstation",
    status: "running",
    revision: 1,
    ...overrides,
  };
}

test("appendEvent 并发写入不丢数据", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createJsonStore(dir);
  const total = 50;
  await Promise.all(
    Array.from({ length: total }, (_, index) => store.appendEvent("monitor", { seq: index })),
  );

  const events = await store.listEvents("monitor", total);
  assert.equal(events.length, total);
  const seqs = events.map((event) => event.seq).sort((a, b) => a - b);
  assert.deepEqual(
    seqs,
    Array.from({ length: total }, (_, index) => index),
  );
});

test("appendEvent 环形截断保留最新上限条数", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createJsonStore(dir);
  const maxItems = 5;
  for (let index = 0; index < 12; index += 1) {
    await store.appendEvent("cap", { seq: index }, maxItems);
  }

  const events = await store.listEvents("cap", 50);
  assert.equal(events.length, maxItems);
  assert.deepEqual(
    events.map((event) => event.seq),
    [11, 10, 9, 8, 7],
  );
});

test("listEvents 非法 channel 抛出 TypeError", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createJsonStore(dir);
  await assert.rejects(() => store.listEvents("bad channel"), TypeError);
});

test("HandoffService 正常推进 created -> updated", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createJsonStore(dir);
  const service = createHandoffService({ store });

  const created = await service.upsertHandoff(makeHandoff());
  assert.equal(created.action, "created");
  assert.equal(created.record.revision, 1);
  assert.equal(created.record.status, "running");

  const updated = await service.upsertHandoff(makeHandoff({ revision: 2, status: "succeeded" }));
  assert.equal(updated.action, "updated");
  assert.equal(updated.record.revision, 2);
  assert.equal(updated.record.status, "succeeded");

  const listed = await service.listHandoffs();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].revision, 2);
});

test("HandoffService 重复同版本同内容返回 idempotent", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createJsonStore(dir);
  const service = createHandoffService({ store });

  await service.upsertHandoff(makeHandoff());
  const again = await service.upsertHandoff(makeHandoff());
  assert.equal(again.action, "idempotent");
  assert.equal(again.record.revision, 1);
  assert.equal(again.record.conflict, undefined);

  const listed = await service.listHandoffs();
  assert.equal(listed.length, 1);
});

test("HandoffService 乱序旧版本返回 ignored_stale 不覆盖", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createJsonStore(dir);
  const service = createHandoffService({ store });

  await service.upsertHandoff(makeHandoff({ revision: 5, status: "succeeded" }));
  const stale = await service.upsertHandoff(makeHandoff({ revision: 3, status: "running" }));

  assert.equal(stale.action, "ignored_stale");
  assert.equal(stale.record.revision, 5);
  assert.equal(stale.record.status, "succeeded");

  const listed = await service.listHandoffs();
  assert.equal(listed[0].revision, 5);
  assert.equal(listed[0].status, "succeeded");
});

test("HandoffService 同版本内容冲突标记 conflict: true", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createJsonStore(dir);
  const service = createHandoffService({ store });

  await service.upsertHandoff(makeHandoff({ revision: 2, status: "running" }));
  const conflict = await service.upsertHandoff(makeHandoff({ revision: 2, status: "failed" }));

  assert.equal(conflict.action, "conflict");
  assert.equal(conflict.record.conflict, true);

  const listed = await service.listHandoffs();
  assert.equal(listed[0].conflict, true);
  assert.equal(listed[0].status, "running");
});

test("HandoffService 非法状态标记为 invalid", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createJsonStore(dir);
  const service = createHandoffService({ store });

  const result = await service.upsertHandoff(makeHandoff({ status: "not_a_status" }));
  assert.equal(result.action, "created");
  assert.equal(result.record.status, "invalid");
  assert.notEqual(result.record.status, "succeeded");
});

test("HandoffService 负 revision 抛出 statusCode 400", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createJsonStore(dir);
  const service = createHandoffService({ store });

  await assert.rejects(
    () => service.upsertHandoff(makeHandoff({ revision: -1 })),
    (error) => {
      assert.equal(error.statusCode, 400);
      return true;
    },
  );

  assert.deepEqual(await service.listHandoffs(), []);
});

test("HandoffService 缺少必填字段抛出 statusCode 400", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createJsonStore(dir);
  const service = createHandoffService({ store });

  await assert.rejects(
    () => service.upsertHandoff({ handoff_id: "broken", revision: 1 }),
    (error) => {
      assert.equal(error.statusCode, 400);
      return true;
    },
  );
});

test("writeState 与 updateState 写入 undefined 抛出 TypeError 且保留原状态文件", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createJsonStore(dir);
  await store.writeState("handoff_board", { revision: 3, status: "running" });

  await assert.rejects(
    () => store.writeState("handoff_board", undefined),
    (error) => {
      assert.ok(error instanceof TypeError);
      assert.equal(error.message, "state value must not be undefined");
      return true;
    },
  );

  await assert.rejects(
    () => store.updateState("handoff_board", () => undefined),
    (error) => {
      assert.ok(error instanceof TypeError);
      assert.equal(error.message, "state value must not be undefined");
      return true;
    },
  );

  const preserved = await store.readState("handoff_board");
  assert.deepEqual(preserved, { revision: 3, status: "running" });
  const rawState = JSON.parse(
    fs.readFileSync(path.join(dir, "state", "handoff_board.json"), "utf8"),
  );
  assert.deepEqual(rawState, { revision: 3, status: "running" });
});

test("appendEvent 对非数组历史文件抛出 STORE_STATE_CORRUPT 且不覆盖原文件", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createJsonStore(dir);
  const eventFile = path.join(dir, "events", "monitor.json");
  fs.mkdirSync(path.dirname(eventFile), { recursive: true });
  const originalRaw = JSON.stringify({ corrupted: true }, null, 2);
  fs.writeFileSync(eventFile, originalRaw, "utf8");

  await assert.rejects(
    () => store.appendEvent("monitor", { seq: 1 }),
    (error) => {
      assert.equal(error.code, "STORE_STATE_CORRUPT");
      assert.equal(error.statusCode, 500);
      return true;
    },
  );

  assert.equal(fs.readFileSync(eventFile, "utf8"), originalRaw);

  // 对抗：listEvents 遇到非数组也必须抛 STORE_STATE_CORRUPT
  await assert.rejects(
    () => store.listEvents("monitor"),
    (error) => {
      assert.equal(error.code, "STORE_STATE_CORRUPT");
      assert.equal(error.statusCode, 500);
      return true;
    },
  );
});

test("store.mjs readJsonFile 遇到损坏 JSON 抛 STORE_JSON_CORRUPT 且 readHandoffs 非数组抛 STORE_STATE_CORRUPT", async (t) => {
  const dir = createTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createJsonStore(dir);
  const handoffsFile = path.join(dir, "handoffs.json");
  fs.writeFileSync(handoffsFile, "{invalid json", "utf8");

  await assert.rejects(
    () => store.readHandoffs(),
    (error) => {
      assert.equal(error.code, "STORE_JSON_CORRUPT");
      assert.equal(error.statusCode, 500);
      return true;
    },
  );

  fs.writeFileSync(handoffsFile, JSON.stringify({ not: "array" }), "utf8");
  await assert.rejects(
    () => store.readHandoffs(),
    (error) => {
      assert.equal(error.code, "STORE_STATE_CORRUPT");
      assert.equal(error.statusCode, 500);
      return true;
    },
  );
});
