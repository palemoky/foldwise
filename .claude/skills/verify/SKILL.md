---
name: verify
description: 验证 smart-bookmarks 的一组改动是否可以算完成：类型检查、单元测试、打包，以及需要在隔离 Chrome profile 里手动确认的检查项。改完代码准备报告完成、或者合并子 agent 的产出之前使用。
---

# 验证改动

## 1. 自动检查（全部通过才往下走）

```sh
npm run typecheck
npm test
npm run build
```

如果隔离的 Chrome 正在加载 `extension/dist` 做调试，`npm run build` 会把它换成不带调试页的正式构建。这种时候改用：

```sh
(cd extension && npx vite build --outDir "$TMPDIR/sb-verify-dist" --emptyOutDir)
```

正式构建的产物里不应该出现调试代码：在产物目录里搜 `dev:spike` 和任意一条 fixture 标题，应该搜不到。

## 2. 按改动类型追加的检查

- **改了写书签的代码**（`extension/src/bookmarks.ts` 或任何调用 `chrome.bookmarks.create/move/remove` 的地方）：必须有单元测试断言「应用后撤销，书签树与之前完全一致」和「中途失败后仍可撤销」。合并前交给 `reviewer` 审。
- **改了 prompt 或 `shared/src/plan.ts`**：跑 `prompt-eval`（见同名 skill），和改动前的命中率比较，不能下降。
- **改了引擎选择**（`extension/src/ai/resolve.ts`）：确认未登录时不会走到积分档；确认每个结果都带着所用引擎的标识。
- **改了 `worker/`**：`npm run dev:worker` 起本地后端，用 curl 走一遍受影响的端点。不部署。
- **改了 `manifest.json`**：检查没有新增非必要的 `permissions`；主机权限只能放在 `optional_host_permissions`。

## 3. 需要用户在隔离 profile 里确认的检查项

自动检查覆盖不到浏览器里的真实行为。涉及界面或 Chrome API 的改动，把下面相关的几条列给用户，请他们在 `npm run dev:chrome` 的浏览器里操作并反馈（环境怎么起见 `dev-env` skill）：

1. 灌入 `zh` fixture，不登录。
2. 手动收藏一个新网页：出现分类建议，点「采纳」后书签进了建议的文件夹。
3. 一键整理：出现预览，逐条显示「原位置 → 新位置」，并标明用的是哪个引擎。
4. 应用，然后撤销。在调试页用「与上次导出比较」确认与整理前完全一致。
5. 设置页：切换引擎、保存和清除 API Key 后刷新页面，状态保持。

## 报告

如实写：哪些跑了并通过、哪些失败（附关键输出）、哪些没跑、哪些要等用户在浏览器里确认。没在浏览器里验证过的界面改动，不要写成「已验证」。
