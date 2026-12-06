// src/api/console-routes.js
// 控制台路由总入口：共享路由由 packages/core 提供，各发行版注入自己的 system-routes。

import { registerSocialV2CoreRoutes } from './routes/social-v2-core-routes.js';
import { registerMediaDrawRoutes } from './routes/media-draw-routes.js';
import { registerSocialV2ToolsRoutes } from './routes/social-v2-tools-routes.js';
import { registerMindMemoryGamesRoutes } from './routes/mind-memory-games-routes.js';
import { registerOneBotRoutes } from './routes/onebot-routes.js';

export function registerConsoleRoutes(add, deps) {
  if (typeof deps?.registerSystemRoutes === 'function') {
    deps.registerSystemRoutes(add, deps);
  }
  registerSocialV2CoreRoutes(add, deps);
  registerMediaDrawRoutes(add, deps);
  registerSocialV2ToolsRoutes(add, deps);
  registerMindMemoryGamesRoutes(add, deps);
  registerOneBotRoutes(add, deps);
}
