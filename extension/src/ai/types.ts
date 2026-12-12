import type { ModelProvider } from '@sb/shared';

/** 三档引擎，数组顺序就是自动选择时的优先级 */
export const ENGINE_ORDER = ['local', 'byok', 'cloud'] as const;
export type EngineId = (typeof ENGINE_ORDER)[number];

export const ENGINE_LABELS: Record<EngineId, string> = {
  local: 'Chrome 本地模型',
  byok: '自己的 API Key',
  cloud: '账户积分',
};

export type Availability =
  /** 现在就能用 */
  | { state: 'ready' }
  /** 用户做一步设置就能用（下载模型、填 Key、登录）。reason 是给用户看的一句话 */
  | { state: 'needs-setup'; reason: string }
  /** 这台设备或这个浏览器用不了 */
  | { state: 'unavailable'; reason: string };

export interface Engine extends ModelProvider {
  readonly id: EngineId;
  availability(): Promise<Availability>;
}
