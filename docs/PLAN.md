# Smart Bookmarks 方案

> 这个文件讲「做什么、为什么、怎么设计」：定位、决策记录、架构、调研和风险。内容相对稳定。
> 做到哪了、下一步做什么，见 [PROGRESS.md](PROGRESS.md)。
> 改了方向或做了取舍，在「决策记录」里加一行并写日期。

## 1. 项目定位

**一句话**：面向非技术普通用户的轻量 AI 收藏夹整理插件——安装即用，不登录、不付费也能整理；需要更好的模型时再用自己的 Key 或充值。

- **目标用户**：收藏夹常年混乱、收藏了就找不到的普通 Chrome/Edge 用户（国内外双市场）。
- **核心场景**：
  1. 收藏网页时，AI 实时推荐归入哪个文件夹（贴着浏览器原生收藏夹做，不另建收藏体系）；
  2. 一键整理现有收藏夹（预览 → 确认 → 可撤销）；
  3. （二期）整理站内收藏夹：Bilibili 收藏夹、YouTube 播放列表。
- **项目性质**：第一个商业试水项目，以练习和积累经验为主，收益为辅。优先选择简单、可维护的方案，避免过度设计。

**非目标（明确不做）**：
- 不做独立的收藏内容库/稍后读（那是 Raindrop/Karakeep 的赛道，太重）；
- 不做团队协作、分享；
- 不抓取页面正文做全文索引（隐私 + 成本 + 审核风险）；
- 不做订阅制（预充值积分即可）。

## 2. 决策记录

| 日期 | 决策 | 理由 |
|---|---|---|
| 2026-07-08 | 后端全栈 Cloudflare Workers Paid | 已是付费用户，边际成本极低，能力齐全 |
| 2026-07-08 | 多模型接入走 AI Gateway（BYOK + fallback + 缓存） | 一个 OpenAI 兼容端点切换所有供应商，无需自写适配层 |
| 2026-07-08 | 试用用户走 Workers AI 免费额度（10K neurons/天），付费用户走商业模型 | 试用成本为零，天然形成免费/付费分层 |
| 2026-07-08 | 计费用积分流水账（ledger），不存余额数字 | 可对账、可退款、防扒 API |
| 2026-07-08 | 支付：海外 Paddle/Lemon Squeezy（MoR，个人可接），国内先卡密/兑换码 | 暂无营业执照；`PaymentProvider` 抽象接口留好微信/支付宝口子 |
| 2026-07-08 | 定价：国内 ¥4.9 / ¥9.9 积分包；海外档位抬高（约 $2.99 / $4.99） | MoR 手续费 5% + $0.50，小额档手续费占比过高 |
| 2026-07-08 | API 用自定义域名（已有），不用 workers.dev | workers.dev 国内不可用 |
| 2026-07-08 | 分类请求只上传标题 + URL + 文件夹树 | 省 token、过 Chrome 商店隐私审核 |
| 2026-07-08 | 站内收藏夹先做 Bilibili，后做 YouTube | 见 §6 调研结论 |
| 2026-07-08 | 试用层模型定为 `@cf/meta/llama-3.1-8b-instruct-fp8` | 实测对比结论见 M0 记录；分类任务不用推理模型（token 浪费在思维链上） |
| 2026-12-12 | 模型引擎顺序改为：Chrome 本地模型 → 用户自己的 API Key → 账户积分；积分与支付的上线排到最后 | 先让产品能跑起来；前两档零后端成本 |
| 2026-12-12 | 登录改为可选，只有用积分档时才需要 | 前两档不需要账户 |
| 2026-12-12 | prompt 与方案校验抽到 `shared/`，引擎接口定在任务层（classify / organize） | 三档引擎共用一份逻辑；以后接决策模型不用改调用方 |
| 2026-12-12 | 决策模型（Jev、Gemini Decision 1）暂不进主路径，只在 prompt-eval 里对比 | 上线不久、无中文和多文件夹的独立数据；不能生成文件夹名 |
| 2026-12-12 | 保留 Cloudflare 后端，但不再新增 Queues、Vectorize 等服务 | 后端只服务积分档；真正绑定的只有 Workers AI、限流、AI Gateway |
| 2026-12-12 | 进展用 Markdown 记录，不用 SQLite；进度单独放 `PROGRESS.md`，本文件只讲方案 | 量级是几十条，可 diff、人和模型都能直接读写；方案和进度混在一个叫 PLAN 的文件里，接手的人容易误解 |
| 2026-12-12 | 调试只在隔离的 Chrome profile（`.dev/chrome-profile`）+ 固定 fixture 上进行 | 不碰真实收藏夹，搞乱了可以一键还原 |
| 2026-12-12 | Chrome 本地模型保留为默认第一档，中文书签也用它；创建会话时不声明语言 | 实测 Chrome 158 / macOS：不声明语言时 14 条样本（10 中文 + 4 英文，10 个文件夹）全部分对，理由为中文，约 1.1 秒/条；声明 zh 则直接不可用；service worker 里可用；上下文窗口 9216 token；首次下载约 6 分钟。样本小且偏简单，整库整理的质量待用 zh fixture 全量评估确认 |
| 2026-12-12 | 本地模型的整理改为逐条分类再汇总，不再一次给一批书签 | 成批整理正确率只有 21–38% 且会把放对的移错；逐条 87.5%、改错 1 条。代价是约 1.5 秒/条 |
| 2026-12-12 | 顶层容器（书签栏、其他书签）不作为分类目标，新文件夹统一建在书签栏下 | 「归入书签栏」等于没整理；少让模型做一个选择 |
| 2026-12-12 | 自己的 Key 一档保持成批整理，不改成逐条 | `deepseek-flash` 在 `zh` fixture 上成批整理 92.5% 正确、改错 0 条、4.3 秒；逐条要发 80 个请求、约 1 分钟，而本地模型逐条的正确率（91–94%）并不更高。只测了这一个模型，弱一些的模型可能不同 |
| 2026-12-12 | 自己的 Key 一档的请求默认带 `thinking: disabled`；服务回 400 时去掉重发并记住 | 分类不需要思考；默认开启思考的模型（`deepseek-flash`）会把输出额度用在思考上，返回空内容。各家关闭思考的参数不统一，只覆盖了 DeepSeek 这种写法 |
| 2026-12-12 | 自己的 Key 一档只支持 OpenAI 兼容格式，不支持 Anthropic 格式的端点 | 预设里的服务商都提供 OpenAI 兼容端点；多一种格式要多写一个适配器，目前没有只能用 Anthropic 格式的需求 |
| 2026-12-12 | Bilibili 的请求在用户已打开的 bilibili.com 标签页里发出（`chrome.scripting`），不从插件页面直接发，也不改写请求头 | 实测：从插件页面发，读接口可用，但写接口（新建收藏夹）被 HTTP 412 拒绝；在 bilibili.com 标签页里发，新建、移动、删除都成功。请求的来源和登录状态与用户平时浏览一致，csrf 在标签页里读，不需要 `cookies` 权限。代价是整理时必须开着一个 bilibili.com 标签页。只在一个账号上各跑了一次 |
| 2026-12-12 | Bilibili 整理的撤销只保证视频回到原收藏夹，不保证收藏夹内的原顺序，预览里写明 | 实测：视频移走再移回后排到收藏夹第 1 条（原来是第 18 条），收藏夹按收藏时间排序。书签的「撤销后顺序完全一致」在这里做不到；用户确认可以接受 |
| 2026-12-12 | Bilibili 正式界面的写保护：只读写用户这次勾选的收藏夹（按 id，默认一个都不勾）和插件自己新建的收藏夹，在客户端里强制；不再靠名字里的 `[test]`。调试构建在此之上仍然只列出、只写名字带 `[test]` 的收藏夹 | `[test]` 是开发期防止误伤真实收藏的办法，正式用户不可能给收藏夹改名。按 id 勾选让「会被动到的范围」由用户在预览前自己划定，写之前重新拉列表核对。其余保护不变：先预览、一个方案只应用一次、第一次写之前存撤销快照、只删自己建的空收藏夹、从不取消收藏、请求间隔 1 秒。调试构建保留 `[test]` 是为了守红线 7，代价是「不带 `[test]`」这条路径只有单元测试覆盖，没在浏览器里跑过 |
| 2026-12-12 | 默认收藏夹被勾选时当作「待整理的一堆」，不作为分类目标 | 和书签里「书签栏不作为分类目标」同理：归入默认收藏夹等于没整理 |
| 2026-12-12 | Bilibili 整理暂时只用 Chrome 本地模型和自己的 Key，不接账户积分 | 积分档要经过后端的任务记录（扣费、应用和撤销回报），而后端还没部署；先不让一个没上线的档位挡住这个功能 |
| 2026-12-12 | 没有打开的 B 站页面时，在后台开一个 `www.bilibili.com` 标签页，用完关掉；用户自己开的标签页不关 | 「先去开一个 B 站页面」对普通用户是多余的一步。只关自己开的，避免关掉用户正在看的视频 |
| 2026-12-12 | B 站的应用和撤销用 `navigator.locks` 独占，同一时间只有一个页面能写 | 两个页面各自限速，合起来的请求间隔会不到 1 秒；同时应用还会互相覆盖撤销快照 |
| 2026-12-12 | manifest 去掉 `cookies` 可选权限，保留 `scripting` | `cookies` 只有「从插件页面直接发」在用，这种方式的写请求已知被 412 拒绝，已删除；`scripting` 是在 B 站页面里发请求所必需的，正式界面也要用，仍然是用到时才申请 |
| 2026-12-12 | 正式构建输出到 `extension/dist-release`，调试构建留在 `extension/dist` | 调试构建靠构建模式保留 `[test]` 限制，而 `npm run build`（每次改完都要跑）原来会覆盖调试 profile 加载的 `dist`，跑一次限制就没了。分开目录后要在调试 profile 里用正式构建必须特意去加载 |
| 2026-12-12 | B 站撤销快照里记账号（mid 的 SHA-256），撤销时账号不一致就拒绝 | 换了账号照常撤销，会把另一个账号的同名空收藏夹当成我们建的删掉，还会删掉原账号的撤销记录。存哈希只是为了本地存储里没有明文 mid，mid 是不大的整数，哈希可以被穷举，不算保密 |
| 2026-12-12 | 「按标题找没记下 id 的新建收藏夹」只在新建循环没走完时起作用：循环结束就重新读列表、认领并清空待确认的标题；服务端明确拒绝的标题立刻去掉；每个标题最多认一个 | 标题一直留在快照里，用户之后自己建的同名空收藏夹会在撤销时被删。残留的窗口：新建循环中途页面被关，而且用户在撤销前恰好建了同名空收藏夹 |
| 2026-12-12 | 不靠 prompt 规则让 Chrome 本地模型「看不出主题就不动」 | 给视频标题加了这条规则后在本地模型上重跑，「一位粉丝想看到自己奔跑的样子」「中国人不蹦洋迪」「火柴人 VS 数学」照样进了新建的「体育赛事」，规则已撤回。只试了一种写法、一批 17 个视频 |
| 2026-12-12 | Bilibili 整理在两档免费引擎之间先用自己的 Key，本地模型作后备；用本地模型时提示归类不够准。书签整理的顺序不变 | 用户实测同一批视频，`deepseek-flash` 的归类明显好于 Chrome 本地模型，prompt 规则救不回来。视频标题不像书签有域名可以参考，对模型的理解能力要求更高。代价：填了 Key 的用户，视频标题会发给服务商而不是留在本机；页面在开始前写明用的是哪一档。用户在设置里锁定某一档时照旧只用那一档 |

## 3. 架构总览

```
Chrome/Edge 插件 (Manifest V3)
   ├─ 引擎 1  Chrome 本地模型（Prompt API，数据不出设备）
   ├─ 引擎 2  用户自己的 API Key（OpenAI 兼容端点，插件直连服务商）
   └─ 引擎 3  账户积分
        │  HTTPS（自定义域名）
        ▼
   Cloudflare Workers（Hono 路由）
        ├─ D1          用户、订单、积分流水、兑换码、整理任务
        ├─ KV          会话 token、配置缓存
        ├─ AI Gateway  多模型统一接入（DeepSeek / Gemini Flash 起步）
        ├─ Workers AI  试用用户推理层
        ├─ Turnstile   注册/领免费额度防刷
        └─ Rate Limiting binding  按用户限流
```

**仓库结构（monorepo）**：

```
smart-bookmarks/
├─ extension/        # 插件（MV3，TypeScript + Vite）
├─ worker/           # 后端（Hono + TypeScript，wrangler.jsonc）
├─ shared/           # 两端共用的类型、prompt、方案校验
├─ fixtures/         # 测试用书签数据
├─ scripts/          # 开发脚本（隔离 profile 启动、prompt-eval）
├─ docs/             # 本计划 + 设计文档
└─ package.json      # npm workspaces
```

## 4. 核心设计

### 4.1 D1 数据模型（草图）

```sql
users          (id, email, google_sub, region, created_at)
credit_ledger  (id, user_id, delta, reason, order_id, created_at)   -- 余额 = SUM(delta)
orders         (id, user_id, provider, provider_order_id, amount_cents,
                currency, credits, status, created_at, paid_at)
redeem_codes   (code, credits, batch, redeemed_by, redeemed_at, created_at)
organize_jobs  (id, user_id, status, plan_json, applied_at, reverted_at, created_at)
```

- `orders.provider`：`paddle | lemonsqueezy | redeem | wechat | alipay`（后两个是预留口子）。
- `organize_jobs.plan_json` 保存整理方案快照，是「预览 → 应用 → 撤销」的依据。

### 4.2 两个抽象接口

```ts
// 模型层：实际实现只有一个——AI Gateway 的 OpenAI 兼容端点，
// 切换供应商 = 换 model 字符串（"deepseek/deepseek-chat"、"google/gemini-flash-..."）
interface ModelProvider {
  classify(input: { title: string; url: string; folderTree: FolderNode[] }): Promise<Suggestion>;
  organize(input: { bookmarks: BookmarkMeta[]; folderTree: FolderNode[] }): Promise<OrganizePlan>;
}

// 支付层：留好国内口子
interface PaymentProvider {
  createOrder(userId: string, sku: Sku): Promise<{ payUrl: string; orderId: string }>;
  verifyCallback(req: Request): Promise<{ orderId: string; paid: boolean }>;
}
```

### 4.3 API 端点（草图）

```
POST /auth/google          POST /auth/email/code       POST /auth/email/verify
GET  /me                   GET  /me/credits
POST /classify             # 单条收藏推荐分类（扣 1 积分或免费额度）
POST /organize/preview     # 生成整理方案（按条数扣积分）
POST /organize/apply       # 标记已应用（实际移动由插件端执行）
POST /organize/revert
POST /pay/checkout         POST /pay/webhook/:provider  POST /redeem
```

### 4.4 插件端关键点

- 收藏推荐：监听 `chrome.bookmarks.onCreated` → 弹出建议 UI，一键采纳（移动到建议文件夹）。
- 一键整理：读取全量书签树 → 后端生成方案 → **本地渲染预览 diff** → 用户确认后由插件端调 `chrome.bookmarks.move` 执行 → 保留撤销快照。移动收藏夹是高危操作，预览和撤销是生死线。
- 登录双轨：海外 Google（`chrome.identity`），国内邮箱验证码。
- 免费额度：新用户送 100 次分类（Turnstile 防刷）。

## 5. 路线

按这个顺序做，每一阶段的任务清单和完成情况见 [PROGRESS.md](PROGRESS.md)：

1. **本地优先（L 阶段）**：不登录就能用，三档引擎，隔离调试环境，写书签路径可撤销。
2. **M3 Bilibili 收藏夹**（调研结论见 §6）。
3. **积分上线与上架**：各项账号配置、生产环境拆分、商店上架。
4. **M4 YouTube、M5 增强**：有留存数据后再排期。

## 6. 站内收藏夹调研结论

| | Bilibili | YouTube |
|---|---|---|
| 收藏形态 | 收藏夹（用户明确的痛点：随手收藏、从不整理） | 播放列表 + Watch Later |
| 接入方式 | 无官方开放 API，但插件可凭用户 cookie 调 web API（`api.bilibili.com/x/v3/fav/*`，写操作需 `bili_jct` csrf） | 官方 Data API v3，需 OAuth 应用 + 审核 |
| 主要风险 | 非官方接口随时可能变更；批量操作触发风控 → 必须限速 + 小批量 | 默认 quota 10,000 units/天，`playlistItems.insert` 一次 50 units，即每天约 200 次移动，批量整理基本不够用；**Watch Later 无 API**（最痛的场景做不了） |
| 结论 | **先做**。国内用户痛点最强，技术可行性高 | 观望。quota 和 Watch Later 限制大，等 M3 验证需求后再决定 |

## 7. 风险清单

| 风险 | 缓解 |
|---|---|
| 弄乱用户收藏夹 → 差评卸载 | 预览 diff + 撤销快照是硬性要求，任何写操作先过预览 |
| 免费额度被刷 | Turnstile + 按账号/IP 限流 + Workers AI 承担试用成本（上限 10K neurons/天） |
| B 站接口变更/风控 | 版本探测 + 错误上报 + 功能降级开关（KV 存 feature flag） |
| 小额支付手续费侵蚀 | 海外档位抬价；国内卡密无手续费（平台抽成另计） |
| 无执照期国内收款合规 | 仅卡密/兑换码，不直接收款；拿证后切正规通道 |
| Chrome 商店审核（书签权限敏感） | 隐私政策明确「只上传标题+URL」；权限最小化（不申请 `<all_urls>`，B 站功能用可选权限 `optional_host_permissions`） |
