/** Every native tool, by module. The host filters them by toolset, version and policy. */

import { accessTools } from './access.js';
import { adminTools } from './admin.js';
import { apiTools } from './api.js';
import { coreTools } from './core.js';
import { flowTools } from './flows.js';
import { planTools } from './plans.js';
import { reviewTools } from './review.js';
import { rolloutTools } from './rollout.js';
import { schemaTools } from './schema.js';
import type { ServerConfig, ToolDef } from './types.js';

export function allTools(cfg: ServerConfig): ToolDef[] {
  return [
    ...coreTools(cfg),
    ...planTools(cfg),
    ...flowTools(cfg),
    ...rolloutTools(cfg),
    ...reviewTools(cfg),
    ...schemaTools(cfg),
    ...accessTools(cfg),
    ...adminTools(cfg),
    ...apiTools(cfg),
  ];
}
