import type { ClassifyInput, OrganizeInput, OrganizePlan, Suggestion } from '@sb/shared';
import { api, ApiError, getToken } from '../api';
import { EngineError } from './errors';
import type { Engine } from './types';

/** 最近一次云端整理的任务信息：应用/撤销时用 jobId 回报状态，界面用 cost / balance 显示扣费 */
export interface CloudJob {
  jobId: string;
  cost: number;
  balance: number;
}

export interface CloudEngine extends Engine {
  readonly id: 'cloud';
  lastJob: CloudJob | null;
}

function toEngineError(err: unknown): never {
  if (err instanceof ApiError) {
    if (err.status === 401) throw new EngineError('登录已过期，请重新登录', 'cloud', 401);
    if (err.status === 402) throw new EngineError('积分不足，请先充值', 'cloud', 402);
    if (err.status === 429) throw new EngineError('请求太频繁，请稍后再试', 'cloud', 429);
    throw new EngineError(`服务器出错（${err.status}）：${err.message}`, 'cloud', err.status);
  }
  throw new EngineError('连不上 Smart Bookmarks 服务器', 'cloud');
}

/**
 * 第三档：账户积分。prompt、分批和扣费都在后端完成，这里只是转发。
 * 这是唯一会花用户钱的引擎，所以 availability 只在已登录时才是 ready，
 * 由 resolve.ts 保证不会在用户不知情时落到这一档。
 */
export function createCloudEngine(): CloudEngine {
  const engine: CloudEngine = {
    id: 'cloud',
    lastJob: null,

    async availability() {
      return (await getToken()) ? { state: 'ready' } : { state: 'needs-setup', reason: '需要先登录账户' };
    },

    async classify(input: ClassifyInput): Promise<Suggestion> {
      try {
        const { folderId, newFolderName, reason } = await api<Suggestion>('/classify', input);
        return { folderId, newFolderName, reason };
      } catch (err) {
        toEngineError(err);
      }
    },

    async organize(input: OrganizeInput): Promise<OrganizePlan> {
      try {
        const res = await api<{ jobId: string; plan: OrganizePlan; cost: number; balance: number }>(
          '/organize/preview',
          input,
        );
        engine.lastJob = { jobId: res.jobId, cost: res.cost, balance: res.balance };
        return res.plan;
      } catch (err) {
        toEngineError(err);
      }
    },
  };
  return engine;
}
