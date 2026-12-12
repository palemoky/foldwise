import { createByokEngine } from './byok';
import { createCloudEngine, type CloudEngine } from './cloud';
import { createLocalEngine, type LocalEngine } from './local';
import type { EngineSet } from './resolve';
import type { Engine } from './types';

/** 比 EngineSet 更精确：界面需要 cloud.lastJob 和 local.prepare */
export interface Engines extends EngineSet {
  local: LocalEngine;
  byok: Engine;
  cloud: CloudEngine;
}

/** 装配三档真实引擎。resolve.ts 不直接依赖它，便于用假引擎单测 */
export function createEngines(): Engines {
  return {
    local: createLocalEngine(),
    byok: createByokEngine(),
    cloud: createCloudEngine(),
  };
}
