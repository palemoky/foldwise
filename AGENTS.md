# Smart Bookmarks

面向普通用户的 AI 收藏夹整理插件（Chrome/Edge，Manifest V3）。动手前先读 [docs/PROGRESS.md](docs/PROGRESS.md)（做到哪了、下一步）；方案和决策的理由在 [docs/PLAN.md](docs/PLAN.md)。

## 目录

- `extension/`：插件，TypeScript + Vite。调试构建在 `extension/dist`（隔离 profile 加载的就是它），正式构建在 `extension/dist-release`
- `worker/`：只有两个静态页面（落地页、隐私政策页），用 Cloudflare Workers 的静态资源托管。没有后端 API
- `shared/`：类型、prompt、方案校验（不依赖浏览器 API，便于单测）
- `fixtures/`：测试用书签数据
- `scripts/`：开发脚本
- `.github/workflows/`：都只检查和打包，不部署、不上传商店
  - `ci.yml`：推 `main` 或提 PR 时跑类型检查、单元测试、正式构建，再用 `scripts/check-release.mjs` 检查构建产物
  - `release.yml`：推 `v*` tag 时打包插件并建草稿 Release，tag 要和 `extension/public/manifest.json` 的版本一致

## 命令

```sh
npm run typecheck     # 全部 workspace 的类型检查
npm test              # 单元测试（vitest）
npm run build         # 构建插件
npm run dev:ext       # 插件 watch 构建
npm run dev:chrome    # 用隔离的 profile 启动 Chrome
```

改完代码先跑 `npm run typecheck && npm test && npm run build`，三个都过才算完成。

## 红线

1. **隐私**：发给任何模型的只有书签标题、URL 和文件夹名。不抓取页面正文。
2. **写书签**：任何移动、新建、删除书签的操作，必须先给用户看预览，并且在第一次写入之前把撤销快照存进 `chrome.storage.local`。新增写路径时要有对应的单元测试，证明撤销后书签树和之前完全一样（包括顺序）。
3. **调试环境**：只在 `npm run dev:chrome` 启动的 profile（`.dev/chrome-profile`）里调试。不要对用户日常使用的 Chrome profile 做任何操作。
4. **机密**：API Key 只存在用户浏览器的 `chrome.storage.local` 里，只发给用户自己填写的服务商，不写进日志。不提交 `.dev/`、任何 key。
5. **线上操作**：没有用户当次明确同意，不运行 `wrangler deploy`、带 `--remote` 的任何命令，不动 Cloudflare 上的任何资源。
6. **模型引擎**：只有两档，用户自己的 API Key → Chrome 本地模型，前一档不可用或运行失败时自动用后一档；用户在设置里指定了某一档时只用那一档。没有我们自己的后端，没有账户、积分和付费。界面在开始前写明这次用的是哪一档（用 Key 时数据会发给用户填写的服务商）。新增任何会调模型的入口都走 `extension/src/ai/resolve.ts`，不另写选择逻辑。
7. **Bilibili（M3）**：只用测试账号，只操作名字带 `[test]` 的收藏夹，写操作默认 dry-run，请求要限速。

## 模型分工

| 角色 | 模型 | 任务 |
|---|---|---|
| 主会话 | 当前模型 | 拆任务、定接口、改 `shared/`、设计 prompt、合并 |
| `implementer`，派活时指定 `model: opus` | Opus | 需要判断的实现：本地引擎、写书签路径、引擎选择逻辑 |
| `implementer`，默认 | Sonnet | 验收标准明确的实现：页面、适配器、测试、fixtures、脚本 |
| `reviewer` | Opus | 合并前审查写书签和引擎选择的改动，只读 |
| `quick-ops`、`ci-watcher` | Haiku | 机械检索、批量 git 操作、等 CI |

派任务时说明要自成一体：要做什么、可以改哪些文件、不能改哪些文件、用什么命令验收。几个任务改的文件不重叠才并行。子 agent 的报告由主会话核对后再采用。

## 进度和提交

- 完成 `docs/PROGRESS.md` 里的一项，就在同一个提交里把它勾掉；阶段性工作结束时更新它开头的「当前状态」和「下一步」。
- 改了方向或做了取舍，在 `docs/PLAN.md` 的「决策记录」表里加一行，写上日期和理由。
- 两个文件不要混：PROGRESS 只记状态和清单，PLAN 只记方案和理由。
- 提交信息用 Conventional Commits（`feat:`、`fix:`、`docs:`、`test:`、`chore:`）。
- 只有用户要求时才提交和推送。
