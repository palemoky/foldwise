# Smart Bookmarks

面向普通用户的 AI 收藏夹整理插件（Chrome/Edge，Manifest V3）。动手前先读 [docs/PROGRESS.md](docs/PROGRESS.md)（做到哪了、下一步）；方案和决策的理由在 [docs/PLAN.md](docs/PLAN.md)。

## 目录

- `extension/`：插件，TypeScript + Vite。调试构建在 `extension/dist`（隔离 profile 加载的就是它），正式构建在 `extension/dist-release`
- `worker/`：后端，Cloudflare Workers + Hono + D1，只服务「账户积分」这一档
- `shared/`：插件和后端共用的类型、prompt、方案校验
- `fixtures/`：测试用书签数据
- `scripts/`：开发脚本

## 命令

```sh
npm run typecheck     # 全部 workspace 的类型检查
npm test              # 单元测试（vitest）
npm run build         # 构建插件
npm run dev:ext       # 插件 watch 构建
npm run dev:worker    # 本地后端（本地 D1/KV，不碰线上）
npm run dev:chrome    # 用隔离的 profile 启动 Chrome
```

改完代码先跑 `npm run typecheck && npm test && npm run build`，三个都过才算完成。

## 红线

1. **隐私**：发给任何模型的只有书签标题、URL 和文件夹名。不抓取页面正文。
2. **写书签**：任何移动、新建、删除书签的操作，必须先给用户看预览，并且在第一次写入之前把撤销快照存进 `chrome.storage.local`。新增写路径时要有对应的单元测试，证明撤销后书签树和之前完全一样（包括顺序）。
3. **调试环境**：只在 `npm run dev:chrome` 启动的 profile（`.dev/chrome-profile`）里调试。不要对用户日常使用的 Chrome profile 做任何操作。
4. **机密**：API Key 只存在用户浏览器的 `chrome.storage.local` 里，不经过我们的后端，不写进日志。不提交 `.dev/`、`.dev.vars`、任何 key。
5. **线上操作**：没有用户当次明确同意，不运行 `wrangler deploy`、`migrate:remote`、带 `--remote` 的任何命令。
6. **模型引擎顺序**：Chrome 本地模型 → 用户自己的 API Key → 账户积分。只在前两档之间自动降级。积分档只在用户看得到并同意的时候用：整理前显示引擎并确认扣费；收藏时的自动推荐默认不用积分档（设置页有单独的开关）。新增任何会调模型的入口都要守这一条。例外：Bilibili 整理在前两档之间先用用户自己的 API Key，本地模型作后备（本地模型按视频标题归类不准），并且不用积分档。
7. **Bilibili（M3）**：只用测试账号，只操作名字带 `[test]` 的收藏夹，写操作默认 dry-run，请求要限速。

## 不要动的部分

积分和支付代码目前冻结：`worker/src/auth.ts`、`worker/src/billing.ts`、`worker/src/providers/payment.ts`、`worker/migrations/`。需要改时先问。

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
