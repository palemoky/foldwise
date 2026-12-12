import type { EngineId } from './types';

/** 引擎调用失败。message 是给用户看的中文，不得包含 API Key */
export class EngineError extends Error {
  constructor(
    message: string,
    readonly engine: EngineId,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'EngineError';
  }
}
