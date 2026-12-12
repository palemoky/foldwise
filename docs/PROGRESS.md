# Smart Bookmarks 进度

> 这个文件只回答三个问题：现在做到哪了、下一步做什么、每一项是否完成。
> 为什么这么做、整体怎么设计，见 [PLAN.md](PLAN.md)。
> 维护规则：完成一项就在同一个提交里勾掉；「当前状态」和「下一步」在每次阶段性工作结束时更新，并改日期。

## 当前状态（2026-12-12）

- 插件不登录就能用：Chrome 本地模型 → 自己的 API Key → 账户积分三档引擎已接入，整理在独立标签页进行，可预览、可撤销。
- 在隔离的 Chrome profile 里跑通了本地模型，并用 `zh` fixture 做了评估：单条分类 82–89% 正确，整库整理 87.5–94% 正确、改错 1–2 条。新文件夹名已是中文的宽类别（摄影、运动健康）。
- 不登录的全流程已在隔离 profile 里手动走通：收藏建议、整理预览、放弃、应用后撤销复原。
- 自己的 Key 一档用 `deepseek-flash` 在 `zh` fixture 上评估过：单条分类 95% 正确，整库整理（成批）92.5% 正确、改错 0 条、4 秒。
- 合并前审查（2026-12-12）发现并已修：手动改接口地址时上一家的 Key 会被带到新地址；同一条建议能在 popup 和系统通知上各采纳一次。其余几条记在 L5，不挡合并。
- 还没做过的验证：`en` / `mixed` fixture；账户积分一档的评估；调试面板的完整手动走查；popup 里采纳后通知失效这一处未在浏览器里试过。设置页的服务商切换已在隔离 profile 里手动确认（2026-12-12）。
- 积分与支付的代码在 2026-07 已写完，但从未部署，各项账号配置都没做。
- `feat/local-first-engines` 已合并到 `main`（2026-12-12）。
- M3 Bilibili 第一阶段已合并到 `main`：在调试页里（只限名字带 `[test]` 的收藏夹）读取 → 模型归类 → 预览 → 应用 → 撤销，在小号上各跑通一次。还没有接进正式界面，正式构建里不包含这些代码。

## 下一步

1. M3 Bilibili 接进正式界面：整理页加 B 站入口；没有 B 站标签页时在后台开一个、用完关掉；去掉只限 `[test]` 的开发期限制前先定好正式的保护方式。
2. L5 里合并前审查留下的几项（采纳的撤销入口、400 重试、两个整理页并发）。

## 进行中：本地优先（L 阶段）

### L0 — 协作约束
- [x] `AGENTS.md`、项目级 agent（`implementer`、`reviewer`）
- [x] 本文件按新优先级重排

### L1 — 隔离调试环境 + 本地模型摸底
- [x] `npm run dev:chrome`：隔离 profile 启动 Chrome
- [x] 插件首次在浏览器里跑起来（需要手动「加载已解压的扩展程序」）
- [x] 本地模型 spike：中文分类效果、service worker 里能否调用、上下文窗口大小。结论写进决策记录

### L2 — 共用逻辑与写路径加固
- [x] 抽 `shared/`（类型、prompt、分批合并、幻觉 id 过滤），worker 和插件共用
- [x] 写路径：撤销快照在第一次写入前落盘、记录原位置 `index`、过滤根节点等不可写文件夹
- [x] vitest + 内存版 `chrome.bookmarks`，覆盖应用、撤销、中途失败

### L3 — 三档引擎（可并行）
- [x] 本地引擎 `extension/src/ai/local.ts`
- [x] BYOK 引擎 `extension/src/ai/byok.ts` + 设置页 `options.html`
- [x] fixtures（中文 / 英文 / 混合 / 500 条）+ dev 构建的调试面板（灌入、重置、导出）
- [x] `prompt-eval`：调试页的「命中率评估」，同一份 fixture 对比各引擎
- [ ] `prompt-eval` 的决策模型一列（需要先拿到 Jev / Gemini Decision 的 API Key 再写适配器）

### L4 — 接成产品
- [x] 引擎选择 `resolve.ts`：本地 → BYOK → 积分，结果标注所用引擎
- [x] 登录改为可选；`background.ts` 门槛改为「有可用引擎」
- [x] 整理流程搬到独立标签页 `app.html`
- [x] 整理页沿用「一个方案只能应用一次」：失败后不能对同一方案重试，否则会覆盖撤销快照（2026-12-12 审查发现，popup 已修）
- [x] `adoptSuggestion`（采纳单条建议）补上目标校验、失败提示和撤销能力，并加测试
- [x] 隐私政策页补充本地模型与 BYOK 的数据流向

### L5 — 收尾
- [x] 项目级 skills：`dev-env`、`verify`、`prompt-eval`
- [x] 在隔离 profile 里走完全流程：不登录 → 收藏建议 → 一键整理 → 撤销后与初始一致（2026-12-12 手动走通）
- [x] 效果验收：分类采纳率抽样 ≥ 70%（Chrome 本地模型在 `zh` fixture 上达标，见下表；其他引擎和其他 fixture 未测）
- [x] 调 prompt：优先选最具体的子文件夹；没有合适的就建议新建；顶层的书签栏不作为分类目标
- [x] 新文件夹名的语言：本地模型有时给中文书签起英文名（Chinese Video Platforms、Railway Services）。prompt 里加了一条，重跑后 10 个新文件夹名全部是中文
- [x] 新文件夹名太窄：整库整理把 4 条健身书签放进「健身计划」、4 条摄影书签放进「摄影构图」（名字取自第一条书签）。prompt 里加了一条「用宽的类别」，重跑后是「运动健康」「摄影」
- [x] 「宽类别」规则之后单条分类少对 2 条（53 → 51）：再跑一遍是 55 条，属于随机波动，规则保留。第一遍整库整理多出的「交通出行」（装了 3 条本该进「旅行」的书签）第二遍没有再出现
- [x] 自己的 Key 用默认开启思考的模型（`deepseek-flash`）时返回空内容：改为所有请求默认关掉思考（`thinking: disabled`），服务不认识这个参数时去掉重发。用真实 Key 确认可用
- [x] 设置页的服务商预设集中到 `extension/src/ai/presets.ts`（接口地址 + 默认模型），加了国内几家服务商
- [x] 用自己的 Key 跑同样的评估（`deepseek-flash`，`zh`，见下表）。结论：这一档保持成批整理
- [ ] 账户积分一档的评估（仍用成批整理，一次都没测过）；`en`、`mixed` fixture 也未测
- [ ] 成批整理会新建和现有文件夹重复的文件夹：`deepseek-flash` 建了「旅行出行」（已有「旅行」）和「AI 工具」（已有「人工智能」），共装了 5 条，占错的 6 条里的大部分
- [x] 设置页手动改接口地址（不经过下拉框）时，Key 不跟到另一个 origin：记回原地址名下，新地址没存过就清空（合并前审查发现）
- [x] popup 里采纳建议后，让系统通知上同一条建议的「采纳」失效（合并前审查发现）
- [ ] 采纳单条建议的撤销入口：从通知采纳的没有撤销入口；popup 关掉后撤销入口也没了。书签已在目标文件夹时，空快照会覆盖上一次采纳的撤销记录
- [ ] `byok.ts` 的 400 重试：服务支持 `thinking` 但不支持 `response_format` 时，会误记成「不认识 thinking」，之后一直不关思考。应该每次只去掉一个参数，或者看响应体提到了哪个参数（未对真实服务验证）
- [ ] 新建文件夹之后保存快照失败（比如 storage 配额满），会留下一个撤销不掉的空文件夹
- [ ] 同时开两个整理页会互相覆盖 `undoSnapshot`：用 `navigator.locks` 或只允许开一个整理页
- [ ] 确认 Chrome 同步往新设备写入书签时会不会逐条触发 `bookmarks.onCreated`；会的话自动推荐要像导入时一样跳过

**评估记录**（Chrome 本地模型，`zh` fixture 全量，Chrome 158，2026-12-12）

| | 最初的 prompt | 调 prompt 后 | 再改为逐条整理 | 加「文件夹名的语言」规则 | 加「宽类别」规则 |
|---|---|---|---|---|---|
| 单条分类：答对（命中 + 正确建议新建），62 条 | 72.6% | 88.7% | 87.1% | 85.5% | 82.3% / 88.7% |
| 单条分类：硬塞进不相关文件夹 | 8 | 2 | 2 | 2 | 3 / 2 |
| 整库整理：整理后正确率，80 条（整理前 22.5%） | 37.5% | 21.3% | **87.5%** | **90.0%** | **91.3% / 93.8%** |
| 整库整理：改错（原来放对被移错） | 5 | 10 | **1** | 2 | 1 / 1 |
| 整库整理：耗时 | 37 s | 45 s | 116 s | 141 s | 138 s / 135 s |

第二、三列的单条分类用的是同一版 prompt，差的 1 条是模型输出的随机波动。第四列和第三列相比，每项都只差 1–2 条，同样在波动范围内，不能说明语言规则让分类变好或变差。最后一列跑了两遍（用 / 分开）：同一版 prompt 的单条分类在 51 和 55 条之间摆动，所以前面各列之间 1–4 条的差距都不足以区分好坏；整库整理两遍都不低于之前。

**评估记录**（自己的 Key，`deepseek-flash`，关闭思考，`zh` fixture 全量，2026-12-12，各跑一遍）

| | 结果 | 对比：Chrome 本地模型 |
|---|---|---|
| 单条分类：答对，62 条 | 95.2%（59 条） | 82–89% |
| 单条分类：硬塞进不相关文件夹 | 0 | 2–3 |
| 单条分类：平均耗时 | 0.7 s | 2.0 s |
| 整库整理（成批）：整理后正确率，80 条 | 92.5% | 91–94%（逐条） |
| 整库整理：改错 | 0 | 1 |
| 整库整理：耗时 | 4.3 s | 135 s |

## 之后

### 积分上线

- [ ] `wrangler.jsonc` 拆 `env.production`（现在顶层是生产域名 + `ENVIRONMENT=development`，直接部署会在线上回显邮箱验证码）
- [ ] AI Gateway：控制台建 authenticated gateway → BYOK 存 DeepSeek/Gemini key → 填 `AI_GATEWAY_URL`、`wrangler secret put AI_GATEWAY_TOKEN`
- [ ] Resend 注册 + 域名验证 → `RESEND_API_KEY` + `EMAIL_FROM`
- [ ] Turnstile 建 site → `TURNSTILE_SECRET`，插件端加 widget
- [ ] Google Cloud 建 OAuth client → `GOOGLE_CLIENT_ID` + manifest 加 oauth2 段和 identity 权限
- [ ] Paddle 注册（sandbox 联调 → live）：建 4 个 price → 填 `PADDLE_PRICE_MAP`、`PADDLE_API_KEY`、`PADDLE_WEBHOOK_SECRET`，webhook 指向 `/pay/webhook/paddle`
- [ ] 爱发电/面包多上架兑换码商品 → 填 `BUY_CODES_URL`
- [ ] 国内网络实测自定义域名的可用性
- [ ] 收紧 CORS 为插件的 `chrome-extension://` origin
- [ ] 确认新版 wrangler 下 `npm run dev:worker` 正常（2026-12-12 升级依赖后未能验证）

### 上架

- [ ] Chrome Web Store 开发者账号（$5 一次性）
- [ ] Edge Partner Center 账号（免费，国内用户主要分发渠道）
- [ ] 隐私政策 + 服务条款页面
- [ ] 官网落地页（前后对比动图是最好的转化素材）
- [ ] 错误监控：Workers Logs / Tail Workers；插件端全局 error 上报端点

### M3 — 站内收藏夹：Bilibili（2 周，调研见 PLAN.md §6）
- [x] 摸底：读接口（登录状态、收藏夹列表、收藏夹内容）从插件页面可用；写接口从插件页面发被 412 拒绝，改在 bilibili.com 标签页里发后新建、移动、删除都成功（2026-12-12，调试页的两栏「Bilibili 摸底」）
- [x] 客户端 `extension/src/bilibili/api.ts`：读、新建、移动、删除；写操作只允许名字带 `[test]` 的收藏夹，默认 dry-run，请求间隔 1 秒
- [x] 撤销的顺序问题：视频移回原收藏夹后会排到第 1 条。已定：不恢复顺序，预览里写明（见 PLAN 决策记录）
- [x] 换测试小号：隔离 profile 里已换成小号登录（2026-12-12）
- [x] 读超过一页的收藏夹：`loadLibrary` 翻页读全（单元测试覆盖；真实账号上只读过不满一页的收藏夹）
- [x] B 站收藏夹整理（调试页，只限 `[test]`）：拉取 → 归类 → 预览 → 应用 → 撤销。小号上实测（2026-12-12，`deepseek-flash`，17 个视频）：分成 5 类，3 条不够准，没有离谱的；应用和撤销各成功一次
- [x] 只叫 `[test]` 的收藏夹算作待整理的一堆，不作为候选分类（否则模型把 17 个视频全归进一个新收藏夹）
- [ ] 发请求的页面从 `www.bilibili.com` 放宽到 `*.bilibili.com` 的任何页面：代码已改，其他子域名（space、t、live…）还没在浏览器里验证
- [ ] 合并前审查（2026-12-12）留下的，接进正式界面前处理：新建收藏夹的请求生效后、快照保存前页面被关掉，会留下一个没有记录的空收藏夹；两个页面同时应用会互相覆盖 `biliUndo`，且各自限速、合起来间隔不到 1 秒；应用前没有重新核对视频是否还在原收藏夹；写操作摸底不存撤销快照（只在调试页用）
- [ ] 正式构建的 manifest 不应声明 `cookies`、`scripting`：现在正式和调试共用一份；`cookies` 只有已知会被 412 拒绝的「直接发」方式在用，可以删
- [ ] 接进正式界面（整理页的 B 站入口、预览、撤销入口）；没有 B 站标签页时在后台开一个、用完关掉
- [ ] 同一个视频在两个以上参与整理的收藏夹里时目前直接跳过，接进正式界面前要告诉用户跳过了几个
- [ ] 归类只看标题，分不准的会被塞进宽泛的类别（奥运开幕式进了「知识科普」）：考虑允许「不确定就不动」
- [ ] 失败降级与提示（接口变更是常态，做好错误上报）

### M4 — YouTube 播放列表（观望后再排期）
- [ ] YouTube Data API OAuth 接入（quota 评估，见 PLAN.md §6）
- [ ] 播放列表整理（Watch Later API 不可访问，范围仅限自建播放列表）

### M5 — 增强（有留存数据后再做）
- [ ] Vectorize 语义去重 / 相似书签合并建议
- [ ] Queues 超大收藏夹异步整理 + 进度推送
- [ ] 死链检测
- [ ] 拿到营业执照后：微信/支付宝 `PaymentProvider` 实现

## 已完成的早期里程碑（2026-07）

这部分是积分与支付那一版的记录，代码已完成。当时没完成的项（账号配置、上架、浏览器验证）已并入上面的「积分上线」「上架」和 L5，这里只保留已完成的。

### M0 — 项目骨架（0.5 周）✅ 2026-07-08
- [x] npm workspaces monorepo：`extension/` + `worker/`
- [x] Worker：Hono + TypeScript + wrangler.jsonc
- [x] D1 建库（本地 + 远程 `9ba5f48a…`）+ 首个 migration（PLAN.md §4.1 全部表）；KV namespace 已建
- [x] 插件：Vite + MV3 脚手架（background 监听收藏事件调 /classify，popup 显示统计与建议）
- [x] 本地开发流程跑通（`wrangler dev` + `/classify` 真实调用 Workers AI 冒烟通过）

**M0 实测记录**：Workers AI 模型选型踩坑——`llama-3.1-8b-instruct` 已弃用（2026-05-30）；
`glm-4.7-flash` 常 60s+ 超时；`gemma-4-26b-a4b-it` 是推理模型，max_tokens 全被思维链吃掉。
最终用 `@cf/meta/llama-3.1-8b-instruct-fp8`（2.7s 返回）。8B 模型分类质量一般
（会把不匹配的书签硬塞进现有文件夹而不是建议新建）→ M1 的 prompt 调优 + 付费模型要解决。

### M1 — MVP：分类推荐 + 一键整理（2–3 周）代码完成 2026-07-08
- [x] GatewayProvider：AI Gateway compat 端点 + 模型 fallback 链（代码就绪，控制台配置见「积分上线」）
- [x] `POST /classify`：认证 + 扣积分（1/次，失败自动退款）→ 推荐文件夹（含新建建议）
- [x] 收藏时通知推荐分类 +「采纳」按钮一键移动（chrome.notifications）
- [x] `POST /organize/preview`：50 条/批分模型调用，tempId 重映射合并方案，过滤模型幻觉 id；按 1 积分/10 条扣费
- [x] 插件端整理预览 diff（旧路径→新路径）+ 应用（快照旧位置）+ 撤销（移回 + 清理空文件夹）
- [x] 登录：邮箱验证码（Resend 未配置时 dev 回显码）；Google OAuth 后端就绪（tokeninfo 校验，client ID 待配）
- [x] 免费额度 100 积分（注册奖励入流水）+ Turnstile 校验（secret 未配置时跳过）+ Rate Limiting binding（AI 30/min/用户，认证 5/min/IP，本地实测 429 生效）

**M1 E2E 实测（本地 wrangler dev + curl 全通）**：发码→登录→注册送 100 → classify 扣 1 →
organize/preview 12 条书签扣 2（模型正确聚出「技术参考」新文件夹并把 6 条技术书签归入）→
apply → 重复 apply 409 → revert → 余额 97 ✅。积分扣减用条件 INSERT 原子防透支，
webhook 幂等靠 orders(provider, provider_order_id) 唯一索引。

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
- [x] 隐私政策页（/privacy）+ 落地页（/）：Workers Assets 与 API 同域同 Worker
