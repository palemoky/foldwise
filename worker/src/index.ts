import { Hono } from 'hono';
import type { Context } from 'hono';
import { cors } from 'hono/cors';
import {
  createSession,
  findOrCreateUserByEmail,
  findOrCreateUserByGoogle,
  issueEmailCode,
  requireAuth,
  verifyEmailCode,
  verifyGoogleIdToken,
  verifyTurnstile,
} from './auth';
import { charge, getBalance, isPaidUser, organizeCost, PRICING, SKUS } from './billing';
import { getModelProvider } from './providers/model';
import { PaddleProvider } from './providers/payment';
import type { BookmarkMeta, FolderNode } from './types';

type AppEnv = { Bindings: Env; Variables: { userId: string } };

const MAX_ORGANIZE_BOOKMARKS = 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const app = new Hono<AppEnv>();

// TODO(M2 上架前): 收紧为插件的 chrome-extension:// origin
app.use('*', cors());

app.get('/health', (c) => c.json({ ok: true, environment: c.env.ENVIRONMENT }));

/** 命中限流返回 429 响应，否则 null 放行 */
async function rateLimited(c: Context<AppEnv>, limiter: RateLimit, key: string) {
  const { success } = await limiter.limit({ key });
  return success ? null : c.json({ error: 'rate limited, try again later' }, 429);
}

function clientIp(c: Context<AppEnv>): string {
  return c.req.header('CF-Connecting-IP') ?? 'local';
}

// ---- 认证 ----

app.post('/auth/email/code', async (c) => {
  const limited = await rateLimited(c, c.env.RL_AUTH, clientIp(c));
  if (limited) return limited;

  const { email, turnstileToken } = await c.req.json<{ email?: string; turnstileToken?: string }>();
  if (!email || !EMAIL_RE.test(email)) return c.json({ error: 'invalid email' }, 400);
  if (!(await verifyTurnstile(c.env, turnstileToken, clientIp(c)))) {
    return c.json({ error: 'turnstile verification failed' }, 403);
  }
  const { devCode } = await issueEmailCode(c, email);
  return c.json({ sent: true, ...(devCode ? { devCode } : {}) });
});

app.post('/auth/email/verify', async (c) => {
  const limited = await rateLimited(c, c.env.RL_AUTH, clientIp(c));
  if (limited) return limited;

  const { email, code } = await c.req.json<{ email?: string; code?: string }>();
  if (!email || !code) return c.json({ error: 'email and code are required' }, 400);
  if (!(await verifyEmailCode(c.env.KV, email, code))) return c.json({ error: 'invalid or expired code' }, 401);

  const user = await findOrCreateUserByEmail(c.env, email);
  const token = await createSession(c.env.KV, user.id);
  return c.json({ token });
});

app.post('/auth/google', async (c) => {
  if (!c.env.GOOGLE_CLIENT_ID) return c.json({ error: 'google auth not configured' }, 501);
  const { idToken } = await c.req.json<{ idToken?: string }>();
  if (!idToken) return c.json({ error: 'idToken is required' }, 400);

  const info = await verifyGoogleIdToken(c.env, idToken);
  if (!info) return c.json({ error: 'invalid google token' }, 401);

  const user = await findOrCreateUserByGoogle(c.env, info.sub, info.email);
  const token = await createSession(c.env.KV, user.id);
  return c.json({ token });
});

// ---- 账户 ----

app.get('/me', requireAuth, async (c) => {
  const userId = c.get('userId');
  const [user, balance, paid] = await Promise.all([
    c.env.DB.prepare('SELECT id, email, region, created_at FROM users WHERE id = ?').bind(userId).first(),
    getBalance(c.env, userId),
    isPaidUser(c.env, userId),
  ]);
  return c.json({ user, balance, paid });
});

app.get('/me/credits', requireAuth, async (c) => {
  return c.json({ balance: await getBalance(c.env, c.get('userId')) });
});

// ---- AI 能力（先扣费，模型失败自动退款）----

async function refund(env: Env, userId: string, amount: number) {
  await env.DB.prepare('INSERT INTO credit_ledger (user_id, delta, reason) VALUES (?, ?, ?)')
    .bind(userId, amount, 'refund')
    .run();
}

app.post('/classify', requireAuth, async (c) => {
  const userId = c.get('userId');
  const limited = await rateLimited(c, c.env.RL_AI, userId);
  if (limited) return limited;

  const body = await c.req.json<{ title?: string; url?: string; folderTree?: FolderNode[] }>();
  if (!body.title || !body.url || !Array.isArray(body.folderTree)) {
    return c.json({ error: 'title, url, folderTree are required' }, 400);
  }

  const balance = await charge(c.env, userId, PRICING.classify, 'classify');
  if (balance === null) return c.json({ error: 'insufficient credits' }, 402);

  try {
    const provider = getModelProvider(c.env, await isPaidUser(c.env, userId));
    const suggestion = await provider.classify({ title: body.title, url: body.url, folderTree: body.folderTree });
    return c.json({ ...suggestion, balance });
  } catch (err) {
    await refund(c.env, userId, PRICING.classify);
    throw err;
  }
});

app.post('/organize/preview', requireAuth, async (c) => {
  const userId = c.get('userId');
  const limited = await rateLimited(c, c.env.RL_AI, userId);
  if (limited) return limited;

  const body = await c.req.json<{ bookmarks?: BookmarkMeta[]; folderTree?: FolderNode[] }>();
  if (!Array.isArray(body.bookmarks) || body.bookmarks.length === 0 || !Array.isArray(body.folderTree)) {
    return c.json({ error: 'bookmarks and folderTree are required' }, 400);
  }
  if (body.bookmarks.length > MAX_ORGANIZE_BOOKMARKS) {
    return c.json({ error: `too many bookmarks, max ${MAX_ORGANIZE_BOOKMARKS} per request` }, 400);
  }

  const cost = organizeCost(body.bookmarks.length);
  const balance = await charge(c.env, userId, cost, 'organize');
  if (balance === null) return c.json({ error: 'insufficient credits', cost }, 402);

  try {
    const provider = getModelProvider(c.env, await isPaidUser(c.env, userId));
    const plan = await provider.organize({ bookmarks: body.bookmarks, folderTree: body.folderTree });
    const jobId = crypto.randomUUID();
    await c.env.DB.prepare('INSERT INTO organize_jobs (id, user_id, plan_json) VALUES (?, ?, ?)')
      .bind(jobId, userId, JSON.stringify(plan))
      .run();
    return c.json({ jobId, plan, cost, balance });
  } catch (err) {
    await refund(c.env, userId, cost);
    throw err;
  }
});

/** 状态流转：preview → applied → reverted。书签移动本身由插件端执行，这里只记录状态供追溯 */
app.post('/organize/apply', requireAuth, async (c) => {
  const { jobId } = await c.req.json<{ jobId?: string }>();
  if (!jobId) return c.json({ error: 'jobId is required' }, 400);
  const result = await c.env.DB.prepare(
    "UPDATE organize_jobs SET status = 'applied', applied_at = unixepoch() WHERE id = ? AND user_id = ? AND status = 'preview'",
  )
    .bind(jobId, c.get('userId'))
    .run();
  if (!result.meta.changes) return c.json({ error: 'job not found or not in preview state' }, 409);
  return c.json({ ok: true });
});

app.post('/organize/revert', requireAuth, async (c) => {
  const { jobId } = await c.req.json<{ jobId?: string }>();
  if (!jobId) return c.json({ error: 'jobId is required' }, 400);
  const result = await c.env.DB.prepare(
    "UPDATE organize_jobs SET status = 'reverted', reverted_at = unixepoch() WHERE id = ? AND user_id = ? AND status = 'applied'",
  )
    .bind(jobId, c.get('userId'))
    .run();
  if (!result.meta.changes) return c.json({ error: 'job not found or not applied' }, 409);
  return c.json({ ok: true });
});

// ---- 充值：兑换码（国内主通道）----

app.post('/redeem', requireAuth, async (c) => {
  const userId = c.get('userId');
  // 防爆破：与认证共用 5 次/分钟额度，按用户维度
  const limited = await rateLimited(c, c.env.RL_AUTH, `redeem:${userId}`);
  if (limited) return limited;

  const { code } = await c.req.json<{ code?: string }>();
  const normalized = code?.trim().toUpperCase();
  if (!normalized) return c.json({ error: 'code is required' }, 400);

  // 原子占用：只有第一个请求能把 redeemed_by 从 NULL 改走
  const claim = await c.env.DB.prepare(
    'UPDATE redeem_codes SET redeemed_by = ?, redeemed_at = unixepoch() WHERE code = ? AND redeemed_by IS NULL',
  )
    .bind(userId, normalized)
    .run();
  if (!claim.meta.changes) return c.json({ error: 'invalid or already used code' }, 400);

  const row = await c.env.DB.prepare('SELECT credits FROM redeem_codes WHERE code = ?')
    .bind(normalized)
    .first<{ credits: number }>();
  const credits = row?.credits ?? 0;

  const orderId = crypto.randomUUID();
  await c.env.DB.batch([
    c.env.DB.prepare(
      "INSERT INTO orders (id, user_id, provider, provider_order_id, amount_cents, currency, credits, status, paid_at) VALUES (?, ?, 'redeem', ?, 0, 'CNY', ?, 'paid', unixepoch())",
    ).bind(orderId, userId, normalized, credits),
    c.env.DB.prepare("INSERT INTO credit_ledger (user_id, delta, reason, order_id) VALUES (?, ?, 'redeem', ?)").bind(
      userId,
      credits,
      orderId,
    ),
  ]);
  return c.json({ credits, balance: await getBalance(c.env, userId) });
});

// ---- 充值：Paddle（海外）----

app.get('/skus', async (c) => {
  return c.json({
    skus: SKUS,
    checkoutAvailable: PaddleProvider.available(c.env),
    // 国内用户购买兑换码的落地链接（爱发电/面包多商品页），未配置则插件端隐藏入口
    buyCodesUrl: c.env.BUY_CODES_URL || null,
  });
});

app.post('/pay/checkout', requireAuth, async (c) => {
  if (!PaddleProvider.available(c.env)) return c.json({ error: 'checkout not configured' }, 501);
  const { skuId } = await c.req.json<{ skuId?: string }>();
  const sku = SKUS.find((s) => s.id === skuId);
  if (!sku) return c.json({ error: 'unknown sku' }, 400);

  const userId = c.get('userId');
  const orderId = crypto.randomUUID();
  const provider = new PaddleProvider(c.env);
  const { payUrl, providerOrderId } = await provider.createOrder(orderId, sku, userId);

  await c.env.DB.prepare(
    "INSERT INTO orders (id, user_id, provider, provider_order_id, amount_cents, currency, credits, status) VALUES (?, ?, 'paddle', ?, ?, ?, ?, 'pending')",
  )
    .bind(orderId, userId, providerOrderId, sku.amountCents, sku.currency, sku.credits)
    .run();
  return c.json({ orderId, payUrl });
});

app.post('/pay/webhook/paddle', async (c) => {
  const provider = new PaddleProvider(c.env);
  let result;
  try {
    result = await provider.verifyCallback(c.req.raw);
  } catch (err) {
    console.warn('[webhook] rejected:', err);
    return c.json({ error: 'invalid webhook' }, 400);
  }
  if (!result.paid) return c.json({ ok: true, ignored: true });

  // 幂等：只有 pending → paid 的状态跃迁会入账，重放/重复投递自然无效
  const updated = await c.env.DB.prepare(
    "UPDATE orders SET status = 'paid', paid_at = unixepoch() WHERE id = ? AND status = 'pending'",
  )
    .bind(result.orderId)
    .run();
  if (updated.meta.changes) {
    const order = await c.env.DB.prepare('SELECT user_id, credits FROM orders WHERE id = ?')
      .bind(result.orderId)
      .first<{ user_id: string; credits: number }>();
    if (order) {
      await c.env.DB.prepare(
        "INSERT INTO credit_ledger (user_id, delta, reason, order_id) VALUES (?, ?, 'recharge', ?)",
      )
        .bind(order.user_id, order.credits, result.orderId)
        .run();
    }
  }
  return c.json({ ok: true });
});

export default app;
