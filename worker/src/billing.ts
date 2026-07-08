/** 充值档位。国内档低价（卡密无手续费），海外档抬价（Paddle 抽 5%+$0.50） */
export interface Sku {
  id: string;
  credits: number;
  amountCents: number;
  currency: 'CNY' | 'USD';
  region: 'cn' | 'intl';
  label: string;
}

export const SKUS: Sku[] = [
  { id: 'cn-49', credits: 600, amountCents: 490, currency: 'CNY', region: 'cn', label: '¥4.9 · 600 积分' },
  { id: 'cn-99', credits: 1500, amountCents: 990, currency: 'CNY', region: 'cn', label: '¥9.9 · 1500 积分' },
  { id: 'intl-299', credits: 600, amountCents: 299, currency: 'USD', region: 'intl', label: '$2.99 · 600 credits' },
  { id: 'intl-499', credits: 1500, amountCents: 499, currency: 'USD', region: 'intl', label: '$4.99 · 1500 credits' },
];

/** 计费规则集中在这里，改价只动这一处 */
export const PRICING = {
  classify: 1,
  /** 整理：每 10 条书签 1 积分，不足 10 条按 1 算 */
  organizePer10: 1,
} as const;

export function organizeCost(bookmarkCount: number): number {
  return Math.max(1, Math.ceil(bookmarkCount / 10) * PRICING.organizePer10);
}

export async function getBalance(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare('SELECT COALESCE(SUM(delta), 0) AS balance FROM credit_ledger WHERE user_id = ?')
    .bind(userId)
    .first<{ balance: number }>();
  return row?.balance ?? 0;
}

/**
 * 原子扣减：INSERT ... SELECT WHERE 余额充足，靠 D1 单写者语义防并发透支。
 * 返回扣减后余额；余额不足返回 null（不写入任何行）。
 */
export async function charge(env: Env, userId: string, amount: number, reason: string): Promise<number | null> {
  if (amount <= 0) throw new Error(`invalid charge amount: ${amount}`);
  const result = await env.DB.prepare(
    `INSERT INTO credit_ledger (user_id, delta, reason)
     SELECT ?1, ?2, ?3
     WHERE (SELECT COALESCE(SUM(delta), 0) FROM credit_ledger WHERE user_id = ?1) >= ?4`,
  )
    .bind(userId, -amount, reason, amount)
    .run();
  if (!result.meta.changes) return null;
  return getBalance(env, userId);
}

export async function grantSignupBonus(env: Env, userId: string): Promise<void> {
  const credits = Number(env.FREE_SIGNUP_CREDITS) || 100;
  await env.DB.prepare('INSERT INTO credit_ledger (user_id, delta, reason) VALUES (?, ?, ?)')
    .bind(userId, credits, 'signup_bonus')
    .run();
}

/** 付费用户 = 有过真金白银入账（充值或兑换码）。决定走商业模型还是 Workers AI 免费层 */
export async function isPaidUser(env: Env, userId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 AS x FROM credit_ledger WHERE user_id = ? AND delta > 0 AND reason IN ('recharge', 'redeem') LIMIT 1",
  )
    .bind(userId)
    .first();
  return row !== null;
}
