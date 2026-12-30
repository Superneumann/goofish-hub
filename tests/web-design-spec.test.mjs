import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const webRoot = join(repoRoot, "web");
const webSrc = join(webRoot, "src");
const componentsDir = join(webSrc, "components");

function read(relativePath) {
  return readFileSync(join(repoRoot, relativePath), "utf8");
}

function listTsx(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listTsx(full));
    } else if (entry.endsWith(".tsx") || entry.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

const BANNED_CLASSES = [
  "bg-emerald-600",
  "bg-indigo-600",
  "border-amber-200",
  "bg-amber-50/70",
  "bg-slate-950",
];

test("index.css 包含核心设计令牌与通用原语", () => {
  const css = read("web/src/index.css");
  assert.match(css, /--background:\s*#f4f6fa/i);
  assert.match(css, /--primary:\s*#4d5ce5/i);
  assert.match(css, /--image-bg:\s*#0f172a/i);
  assert.match(css, /\.callout-accent\b/);
  assert.match(css, /tabular-nums/);
});

test("web/src/components 与 App.tsx 不含被淘汰的硬编码颜色类", () => {
  const files = [...listTsx(componentsDir), join(webSrc, "App.tsx")];
  const violations = [];
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    for (const cls of BANNED_CLASSES) {
      if (content.includes(cls)) {
        violations.push(`${file} -> ${cls}`);
      }
    }
  }
  assert.deepEqual(violations, [], `发现硬编码颜色类：${violations.join(", ")}`);
});

test("关键业务面板正确导入并使用 StatusBadge 与 ImageFrame", () => {
  const statusBadgeFiles = [
    "web/src/App.tsx",
    "web/src/components/overview-panel.tsx",
    "web/src/components/pricing-panel.tsx",
    "web/src/components/ops-panel.tsx",
    "web/src/components/handoffs-panel.tsx",
    "web/src/components/events-panel.tsx",
    "web/src/components/drafts-panel.tsx",
  ];
  for (const rel of statusBadgeFiles) {
    const content = read(rel);
    assert.match(
      content,
      /from\s+["']@\/components\/ui\/status-badge["']/,
      `${rel} 应导入 StatusBadge`,
    );
    assert.match(content, /<StatusBadge\b/, `${rel} 应使用 StatusBadge`);
  }

  const drafts = read("web/src/components/drafts-panel.tsx");
  assert.match(
    drafts,
    /from\s+["']@\/components\/ui\/image-frame["']/,
    "drafts-panel.tsx 应导入 ImageFrame",
  );
  assert.match(drafts, /<ImageFrame\b/, "drafts-panel.tsx 应使用 ImageFrame");
});

test("vite 构建产物存在且入口引用的资源文件齐全", () => {
  const distIndex = join(webRoot, "dist", "index.html");
  assert.ok(existsSync(distIndex), "缺少 web/dist/index.html，请先执行 vite 构建");
  const html = readFileSync(distIndex, "utf8");

  const assetRefs = [...html.matchAll(/(?:src|href)=["'](\/assets\/[^"']+)["']/g)].map(
    (match) => match[1],
  );
  assert.ok(assetRefs.length > 0, "dist/index.html 未引用任何 /assets/ 构建资源");

  for (const ref of assetRefs) {
    const assetPath = join(webRoot, "dist", ref.replace(/^\//, ""));
    assert.ok(existsSync(assetPath), `构建产物缺少入口引用的资源：${ref}`);
  }

  const assetsDir = join(webRoot, "dist", "assets");
  const assets = readdirSync(assetsDir);
  assert.ok(
    assets.some((name) => name.endsWith(".js")),
    "web/dist/assets 中缺少 JS 产物",
  );
  assert.ok(
    assets.some((name) => name.endsWith(".css")),
    "web/dist/assets 中缺少 CSS 产物",
  );
});
