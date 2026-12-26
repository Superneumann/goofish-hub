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
