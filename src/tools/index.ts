/** Every native tool, by module. The host filters them by toolset, version and policy. */

import { apiTools } from './api.js';
import { coreTools } from './core.js';
import { planTools } from './plans.js';
import type { ServerConfig, ToolDef } from './types.js';

export function allTools(cfg: ServerConfig): ToolDef[] {
  return [...coreTools(cfg), ...planTools(cfg), ...apiTools(cfg)];
}
