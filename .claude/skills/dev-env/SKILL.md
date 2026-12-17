---
name: dev-env
description: 启动 smart-bookmarks 的隔离调试环境（插件 watch 构建、隔离的 Chrome profile），并灌入测试书签。要在浏览器里试插件、复现问题、手动验证改动时使用。
---

# 隔离调试环境

调试只在仓库内的隔离 profile（`.dev/chrome-profile`）里进行。不要对用户日常的 Chrome 做任何操作，也不要用浏览器自动化工具去连用户日常的 Chrome 来测这个插件。

## 启动

1. 插件 watch 构建（后台运行，保持开着）：`npm run dev:ext`
   - 这是 development 模式的构建，产物里带调试页 `dev.html`。`npm run build` 是正式构建，不带调试页，输出到 `extension/dist-release`，不会动 `extension/dist`。隔离 profile 里只加载 `extension/dist`：正式构建的 B 站整理没有 `[test]` 限制，不要把 `dist-release` 加载进这个 profile，除非用户明确要在测试账号上验证正式构建。
2. 隔离的 Chrome：`npm run dev:chrome`
   - 首次需要用户在 `chrome://extensions` 打开「开发者模式」，点「加载已解压的扩展程序」，选 `extension/dist`。这一步只能由用户来点，之后这个 profile 会记住。
   - 代码改动后 watch 会重新构建，但 Chrome 不会自动重载：请用户在 `chrome://extensions` 点插件卡片上的刷新按钮。改了 `manifest.json` 或 `background.ts` 时必须刷新。

## 同时装调试构建和正式构建

只在用户明确要对比两个版本时做。在 `chrome://extensions` 里分别加载 `extension/dist`（橙色图标，名字带 `[DEV]`）和 `extension/dist-release`（蓝色图标）。两个插件 ID 不同，设置、API Key、撤销记录和写书签的锁都各自独立，但操作的是同一份书签：

- 同一时间只用其中一个整理或撤销，两边的锁互相看不见；撤销完一个再用另一个。
- 收藏一个网页时两个都会调模型、都会弹通知。只想看一个时，停用另一个。
- 正式构建的 B 站整理没有 `[test]` 限制，这个 profile 里只能登录测试账号。

## 测试数据

点插件图标 →「🛠 调试页」：

- 「测试书签」：选一个 fixture（`fixtures/` 下的 zh / en / mixed / large），「清空并灌入」。
- 验证撤销是否干净：灌入 → 导出 → 整理并应用 → 撤销 → 导出 →「与上次导出比较」应显示完全一致。
- 想用真实数据：请用户从日常 Chrome 导出书签 HTML，再在隔离 profile 的书签管理器里导入。操作的是副本。

## 回到全新状态

关掉隔离的 Chrome 后删除 `.dev/chrome-profile`。只关你自己启动的那个进程（命令行里带 `--user-data-dir=…/.dev/chrome-profile` 的），不要关用户的 Chrome。

## 看日志

- service worker：`chrome://extensions` → 插件卡片 →「Service Worker」链接。
- popup、设置页、整理页：在页面上右键 → 检查。
- 这些都在隔离的 Chrome 里，需要用户把报错贴回来，或者让调试页把结果输出成可复制的文本。
