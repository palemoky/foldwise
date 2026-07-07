import type { Context, MiddlewareHandler } from 'hono';
import { grantSignupBonus } from './billing';

const SESSION_TTL = 60 * 60 * 24 * 30; // 30 天
const CODE_TTL = 60 * 10;
const MAX_CODE_TRIES = 5;

type AppEnv = { Bindings: Env; Variables: { userId: string } };

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function createSession(kv: KVNamespace, userId: string): Promise<string> {
  const token = randomToken();
  await kv.put(`sess:${token}`, userId, { expirationTtl: SESSION_TTL });
  return token;
}

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const header = c.req.header('Authorization');
  const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return c.json({ error: 'unauthorized' }, 401);
  const userId = await c.env.KV.get(`sess:${token}`);
  if (!userId) return c.json({ error: 'unauthorized' }, 401);
  c.set('userId', userId);
  await next();
};

// ---- 邮箱验证码 ----

export async function issueEmailCode(c: Context<AppEnv>, email: string): Promise<{ devCode?: string }> {
  const code = String(Math.floor(100000 + Math.random() * 900000));
  await c.env.KV.put(`emailcode:${email}`, JSON.stringify({ code, tries: 0 }), {
    expirationTtl: CODE_TTL,
  });

  if (c.env.RESEND_API_KEY) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${c.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: c.env.EMAIL_FROM,
        to: [email],
        subject: `Smart Bookmarks 登录验证码：${code}`,
        text: `你的验证码是 ${code}，10 分钟内有效。如非本人操作请忽略。`,
      }),
    });
    if (!res.ok) throw new Error(`send email failed: ${res.status} ${await res.text()}`);
    return {};
  }

  // 未配置发信服务：仅开发环境允许，验证码直接回显方便联调
  if (c.env.ENVIRONMENT !== 'development') throw new Error('email sender not configured');
  console.log(`[dev] email code for ${email}: ${code}`);
  return { devCode: code };
}

/** 校验验证码。通过则删除；失败累计次数，超限作废 */
export async function verifyEmailCode(kv: KVNamespace, email: string, code: string): Promise<boolean> {
  const key = `emailcode:${email}`;
  const raw = await kv.get(key);
  if (!raw) return false;
  const state = JSON.parse(raw) as { code: string; tries: number };
  if (state.code === code) {
    await kv.delete(key);
    return true;
  }
  state.tries += 1;
  if (state.tries >= MAX_CODE_TRIES) await kv.delete(key);
  else await kv.put(key, JSON.stringify(state), { expirationTtl: CODE_TTL });
  return false;
}

// ---- 用户 ----

export interface User {
  id: string;
  email: string | null;
  google_sub: string | null;
  region: string;
}

export async function findOrCreateUserByEmail(env: Env, email: string): Promise<User> {
  const existing = await env.DB.prepare('SELECT id, email, google_sub, region FROM users WHERE email = ?')
    .bind(email)
    .first<User>();
  if (existing) return existing;
  return createUser(env, { email, region: 'cn' }); // 邮箱验证码是国内登录通道，region 默认 cn
}

export async function findOrCreateUserByGoogle(env: Env, sub: string, email: string | null): Promise<User> {
  const bySub = await env.DB.prepare('SELECT id, email, google_sub, region FROM users WHERE google_sub = ?')
    .bind(sub)
    .first<User>();
  if (bySub) return bySub;

  if (email) {
    // 邮箱已注册过 → 绑定 google_sub，而不是新建账号（避免同一人两个积分账户）
    const byEmail = await env.DB.prepare('SELECT id, email, google_sub, region FROM users WHERE email = ?')
      .bind(email)
      .first<User>();
    if (byEmail) {
      await env.DB.prepare('UPDATE users SET google_sub = ? WHERE id = ?').bind(sub, byEmail.id).run();
      return { ...byEmail, google_sub: sub };
    }
  }
  return createUser(env, { email, google_sub: sub, region: 'intl' });
}

async function createUser(
  env: Env,
  fields: { email?: string | null; google_sub?: string | null; region: string },
): Promise<User> {
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO users (id, email, google_sub, region) VALUES (?, ?, ?, ?)')
    .bind(id, fields.email ?? null, fields.google_sub ?? null, fields.region)
    .run();
  await grantSignupBonus(env, id);
  return { id, email: fields.email ?? null, google_sub: fields.google_sub ?? null, region: fields.region };
}

// ---- Google idToken 校验 ----

export async function verifyGoogleIdToken(
  env: Env,
  idToken: string,
): Promise<{ sub: string; email: string | null } | null> {
  if (!env.GOOGLE_CLIENT_ID) return null;
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
  if (!res.ok) return null;
  const info = (await res.json()) as { aud?: string; sub?: string; email?: string; email_verified?: string };
  if (info.aud !== env.GOOGLE_CLIENT_ID || !info.sub) return null;
  return { sub: info.sub, email: info.email_verified === 'true' ? (info.email ?? null) : null };
}

// ---- Turnstile ----

/** 未配置 secret 时跳过（本地开发）；配置后强制校验 */
export async function verifyTurnstile(env: Env, token: string | undefined, ip: string | undefined): Promise<boolean> {
  if (!env.TURNSTILE_SECRET) return true;
  if (!token) return false;
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: env.TURNSTILE_SECRET, response: token, remoteip: ip }),
  });
  const data = (await res.json()) as { success: boolean };
  return data.success;
}
