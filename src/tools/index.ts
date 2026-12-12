/** Every native tool, by module. The host filters them by toolset, version and policy. */

import { apiTools } from './api.js';
import { coreTools } from './core.js';
import { flowTools } from './flows.js';
import { planTools } from './plans.js';
import { reviewTools } from './review.js';
import { rolloutTools } from './rollout.js';
import type { ServerConfig, ToolDef } from './types.js';

export function allTools(cfg: ServerConfig): ToolDef[] {
  return [
    ...coreTools(cfg),
    ...planTools(cfg),
    ...flowTools(cfg),
    ...rolloutTools(cfg),
    ...reviewTools(cfg),
    ...apiTools(cfg),
  ];
}
