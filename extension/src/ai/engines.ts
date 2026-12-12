import { createByokEngine } from './byok';
import { createLocalEngine, type LocalEngine } from './local';
import type { EngineSet } from './resolve';
import type { Engine } from './types';

/** 比 EngineSet 更精确：界面需要 local.prepare */
export interface Engines extends EngineSet {
  byok: Engine;
  local: LocalEngine;
}

/** 装配两档真实引擎。resolve.ts 不直接依赖它，便于用假引擎单测 */
export function createEngines(): Engines {
  return {
    byok: createByokEngine(),
    local: createLocalEngine(),
  };
}
