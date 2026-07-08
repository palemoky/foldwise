/**
 * 支付层。无营业执照期间的两条路：
 * - 海外：Paddle（Merchant of Record，个人可注册）→ PaddleProvider
 * - 国内：卡密/兑换码（在爱发电、面包多等平台售卖），不走 PaymentProvider，
 *   而是 POST /redeem 直接入账（orders.provider = 'redeem'）
 * 拿到营业执照后：新增 WechatPayProvider / AlipayProvider 实现即可。
 */

import type { Sku } from '../billing';

export interface CheckoutResult {
  payUrl: string;
  orderId: string;
  providerOrderId: string;
}

export interface WebhookResult {
  /** 我们的 orders.id（来自 custom_data） */
  orderId: string;
  paid: boolean;
}

export interface PaymentProvider {
  createOrder(orderId: string, sku: Sku, userId: string): Promise<CheckoutResult>;
  /** 校验回调签名并解析。签名不合法抛错；合法但非成交事件返回 paid: false */
  verifyCallback(req: Request): Promise<WebhookResult>;
}

// ---- Paddle Billing ----

export class PaddleProvider implements PaymentProvider {
  constructor(private env: Env) {}

  static available(env: Env): boolean {
    return Boolean(env.PADDLE_API_KEY && env.PADDLE_PRICE_MAP);
  }

  private get apiBase(): string {
    // as string：wrangler types 会把 vars 默认值生成为字面量类型
    return (this.env.PADDLE_ENV as string) === 'live' ? 'https://api.paddle.com' : 'https://sandbox-api.paddle.com';
  }

  /** 服务端创建 transaction，返回 Paddle 托管收银台链接（需在 Paddle 后台配置 default payment link） */
  async createOrder(orderId: string, sku: Sku, userId: string): Promise<CheckoutResult> {
    const priceMap = JSON.parse(this.env.PADDLE_PRICE_MAP) as Record<string, string>;
    const priceId = priceMap[sku.id];
    if (!priceId) throw new Error(`no paddle price configured for sku ${sku.id}`);

    const res = await fetch(`${this.apiBase}/transactions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.env.PADDLE_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [{ price_id: priceId, quantity: 1 }],
        custom_data: { orderId, userId },
      }),
    });
    if (!res.ok) throw new Error(`paddle create transaction failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
    const data = (await res.json()) as { data: { id: string; checkout: { url: string | null } } };
    if (!data.data.checkout.url) {
      throw new Error('paddle returned no checkout url — configure a default payment link in Paddle dashboard');
    }
    return { payUrl: data.data.checkout.url, orderId, providerOrderId: data.data.id };
  }

  /**
   * Paddle-Signature: "ts=<unix>;h1=<hex>"，签名内容为 `${ts}:${rawBody}` 的 HMAC-SHA256。
   * https://developer.paddle.com/webhooks/signature-verification
   */
  async verifyCallback(req: Request): Promise<WebhookResult> {
    const secret = this.env.PADDLE_WEBHOOK_SECRET;
    if (!secret) throw new Error('PADDLE_WEBHOOK_SECRET not configured');

    const signature = (req.headers.get('Paddle-Signature') ?? '').trim();
    const parts = Object.fromEntries(signature.split(';').map((p) => p.split('=') as [string, string]));
    const ts = parts['ts'];
    const h1 = parts['h1'];
    if (!ts || !h1) throw new Error('malformed Paddle-Signature header');

    // 5 分钟时间窗，防重放
    if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) throw new Error('webhook timestamp too old');

    const rawBody = await req.text();
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ts}:${rawBody}`));
    const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (!timingSafeEqual(expected, h1.toLowerCase())) throw new Error('invalid webhook signature');

    const event = JSON.parse(rawBody) as {
      event_type: string;
      data: { id: string; custom_data?: { orderId?: string } };
    };
    const orderId = event.data.custom_data?.orderId;
    if (!orderId) throw new Error('webhook missing custom_data.orderId');
    return { orderId, paid: event.event_type === 'transaction.completed' };
  }
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
