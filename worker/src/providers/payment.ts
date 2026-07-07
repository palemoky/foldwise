/**
 * 支付抽象层（M2 实现）。
 *
 * 无营业执照期间的两条路：
 * - 海外：Paddle 或 Lemon Squeezy（Merchant of Record，个人可注册）→ 实现本接口
 * - 国内：卡密/兑换码（在爱发电、面包多等平台售卖），不走本接口，
 *   而是独立的 POST /redeem 路由直接入账（orders.provider = 'redeem'）
 *
 * 拿到营业执照后：新增 WechatPayProvider / AlipayProvider 实现即可，
 * orders 表的 provider 字段已预留。
 */

export interface Sku {
  id: string;
  credits: number;
  amountCents: number; // 最小货币单位
  currency: 'CNY' | 'USD';
}

export interface PaymentProvider {
  /** 创建订单，返回收银台跳转链接 */
  createOrder(userId: string, sku: Sku): Promise<{ payUrl: string; orderId: string }>;
  /** 校验 webhook 回调签名并解析结果；入账由调用方写 credit_ledger（幂等靠 orders 表唯一索引） */
  verifyCallback(req: Request): Promise<{ orderId: string; paid: boolean }>;
}
