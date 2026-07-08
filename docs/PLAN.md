# Smart Bookmarks 实施计划

> 本文档是项目的单一事实来源（迭代跟踪用）。每个里程碑用复选框跟踪进度，完成后勾选；决策变更时直接修改「决策记录」并注明日期。

## 1. 项目定位

**一句话**：面向非技术普通用户的轻量 AI 收藏夹整理插件——安装、付费、整理，开箱即用。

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

## 3. 架构总览

```
Chrome/Edge 插件 (Manifest V3)
   │  HTTPS（自定义域名）
   ▼
Cloudflare Workers（Hono 路由）
   ├─ D1          用户、订单、积分流水、兑换码、整理任务
   ├─ KV          会话 token、配置缓存
   ├─ AI Gateway  多模型统一接入（DeepSeek / Gemini Flash 起步）
   ├─ Workers AI  试用用户推理层（@cf/meta/llama-3.1-8b）
   ├─ Turnstile   注册/领免费额度防刷
   ├─ Rate Limiting binding  按用户限流
   ├─ Cron Triggers  对账、清理过期会话
   └─ （二期）Queues 批量整理 / Vectorize 语义去重
```

**仓库结构（monorepo）**：

```
smart-bookmarks/
├─ extension/        # 插件（MV3，TypeScript + Vite）
├─ worker/           # 后端（Hono + TypeScript，wrangler.jsonc）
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

## 5. 里程碑

### M0 — 项目骨架（0.5 周）✅ 2026-07-08
- [x] npm workspaces monorepo：`extension/` + `worker/`
- [x] Worker：Hono + TypeScript + wrangler.jsonc
- [x] D1 建库（本地 + 远程 `9ba5f48a…`）+ 首个 migration（§4.1 全部表）；KV namespace 已建
- [x] 插件：Vite + MV3 脚手架（background 监听收藏事件调 /classify，popup 显示统计与建议）
- [x] 本地开发流程跑通（`wrangler dev` + `/classify` 真实调用 Workers AI 冒烟通过）
- [ ] 遗留：wrangler.jsonc 填自定义域名 route（域名待定）；插件在 Chrome 手动加载验证

**M0 实测记录**：Workers AI 模型选型踩坑——`llama-3.1-8b-instruct` 已弃用（2026-05-30）；
`glm-4.7-flash` 常 60s+ 超时；`gemma-4-26b-a4b-it` 是推理模型，max_tokens 全被思维链吃掉。
最终用 `@cf/meta/llama-3.1-8b-instruct-fp8`（2.7s 返回）。8B 模型分类质量一般
（会把不匹配的书签硬塞进现有文件夹而不是建议新建）→ M1 的 prompt 调优 + 付费模型要解决。

### M1 — MVP：分类推荐 + 一键整理（2–3 周）代码完成 2026-07-08
- [x] GatewayProvider：AI Gateway compat 端点 + 模型 fallback 链（代码就绪，控制台建 gateway + BYOK 见下方遗留）
- [x] `POST /classify`：认证 + 扣积分（1/次，失败自动退款）→ 推荐文件夹（含新建建议）
- [x] 收藏时通知推荐分类 +「采纳」按钮一键移动（chrome.notifications）
- [x] `POST /organize/preview`：50 条/批分模型调用，tempId 重映射合并方案，过滤模型幻觉 id；按 1 积分/10 条扣费
- [x] 插件端整理预览 diff（旧路径→新路径）+ 应用（快照旧位置）+ 撤销（移回 + 清理空文件夹）
- [x] 登录：邮箱验证码（Resend 未配置时 dev 回显码）；Google OAuth 后端就绪（tokeninfo 校验，client ID 待配）
- [x] 免费额度 100 积分（注册奖励入流水）+ Turnstile 校验（secret 未配置时跳过）+ Rate Limiting binding（AI 30/min/用户，认证 5/min/IP，本地实测 429 生效）
- [ ] 效果验收：分类采纳率抽样 ≥ 70%（需真实使用数据）
- [ ] 浏览器手动验证插件全流程（登录→收藏建议→一键整理→撤销）

**M1 E2E 实测（本地 wrangler dev + curl 全通）**：发码→登录→注册送 100 → classify 扣 1 →
organize/preview 12 条书签扣 2（模型正确聚出「技术参考」新文件夹并把 6 条技术书签归入）→
apply → 重复 apply 409 → revert → 余额 97 ✅。积分扣减用条件 INSERT 原子防透支，
webhook 幂等靠 orders(provider, provider_order_id) 唯一索引。

**M1 遗留（需要控制台/账号操作，代码已留好口子）**：
1. AI Gateway：控制台建 authenticated gateway → BYOK 存 DeepSeek/Gemini key →
   `AI_GATEWAY_URL` 填 compat 端点、`wrangler secret put AI_GATEWAY_TOKEN`
2. Resend 注册 + 域名验证 → `RESEND_API_KEY` + `EMAIL_FROM`
3. Turnstile 建 site → `TURNSTILE_SECRET`（插件端 widget M2 一起做）
4. Google Cloud 建 OAuth client → `GOOGLE_CLIENT_ID` + 插件 manifest 加 oauth2 段 + identity 权限
5. wrangler.jsonc 填自定义域名 route 后 `wrangler deploy`

### M2 — 付费闭环（1–2 周）代码完成 2026-07-08
- [x] 积分流水账 + `GET /me/credits`（M1 已完成）
- [x] 兑换码：`npm -w worker run codes:gen -- --count N --credits N --batch <批次> [--remote]`
      生成 Crockford Base32 卡密（SB-XXXXX-XXXXX）写入 D1；`POST /redeem` 原子占用
      （UPDATE … WHERE redeemed_by IS NULL）防并发双兑，按用户 5 次/分钟防爆破
- [x] Paddle Billing 接入（选 Paddle 而非 Lemon Squeezy：LS 被 Stripe 收购后新商户注册受限）：
      服务端建 transaction 返回收银台链接；webhook HMAC-SHA256 验签 + 5 分钟时间窗 +
      pending→paid 状态跃迁幂等。E2E 实测：正确签名入账、重放不双记、篡改签名 400 ✅
- [x] 插件内充值/兑换入口：兑换码输入框 + 按地区显示充值档位（Paddle 未配置自动隐藏）+
      国内「购买兑换码」链接（BUY_CODES_URL）
- [ ] 上架 Chrome Web Store + Edge 加载项商店（需开发者账号，见 §8）
- [x] 隐私政策页（/privacy）+ 落地页（/）：Workers Assets 与 API 同域同 Worker

**M2 遗留（需要账号操作）**：
1. Paddle 注册（sandbox 联调 → live）：建 4 个 price 对应 SKU → `PADDLE_PRICE_MAP` 填
   JSON 映射、`wrangler secret put PADDLE_API_KEY / PADDLE_WEBHOOK_SECRET`、
   后台配 default payment link、webhook 指向 https://<域名>/pay/webhook/paddle
2. 爱发电/面包多上架兑换码商品 → `BUY_CODES_URL` 填商品页
3. 上架流程：CWS $5 注册 + Edge Partner Center；截图/宣传素材；落地页「安装」按钮换真实商店链接

### M3 — 站内收藏夹：Bilibili（2 周，见 §6）
- [ ] host permission `api.bilibili.com`，用用户 cookie 调收藏夹 API（列出/新建/移动）
- [ ] B 站收藏夹整理：拉取 → AI 归类 → 预览 → 应用（限速，防风控）
- [ ] 失败降级与提示（接口变更是常态，做好错误上报）

### M4 — YouTube 播放列表（观望后再排期）
- [ ] YouTube Data API OAuth 接入（quota 评估，见 §6）
- [ ] 播放列表整理（Watch Later API 不可访问，范围仅限自建播放列表）

### M5 — 增强（有留存数据后再做）
- [ ] Vectorize 语义去重 / 相似书签合并建议
- [ ] Queues 超大收藏夹异步整理 + 进度推送
- [ ] 死链检测
- [ ] 拿到营业执照后：微信/支付宝 `PaymentProvider` 实现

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

## 8. 上架与运营清单

- [ ] Chrome Web Store 开发者账号（$5 一次性）
- [ ] Edge Partner Center 账号（免费，国内用户主要分发渠道）
- [ ] 隐私政策 + 服务条款页面
- [ ] 官网落地页（前后对比动图是最好的转化素材）
- [ ] 错误监控：Workers Logs / Tail Workers；插件端全局 error 上报端点
