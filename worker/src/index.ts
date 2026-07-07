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
import { charge, getBalance, isPaidUser, organizeCost, PRICING } from './billing';
import { getModelProvider } from './providers/model';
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

// ---- M2 占位 ----

for (const path of ['/pay/checkout', '/pay/webhook/:provider', '/redeem']) {
  app.post(path, (c) => c.json({ error: 'not implemented' }, 501));
}

export default app;
