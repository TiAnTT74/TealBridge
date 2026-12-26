// TealBridge (青桥) · pure-dsh 入口（共享主引擎已统一至 packages/core/bridge/src/bridge-core.js）
// 用法：node src/bridge.js （先编辑 ../data/config.json 或 ../config.json）
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBridge } from '../../../packages/core/bridge/src/bridge-core.js';
import { NodeApiClient, unwrap, createTurnCollector, discoverDshLaunchToken } from './dsh-client.js';
import { createAntigravityCli, normalizeAntigravityCliConfig } from './antigravity-cli.js';
import { getCreditOverview, getModelListWithRates } from './workbuddy-ledger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

runBridge({
  edition: 'dsh',
  bridgeRoot: path.resolve(__dirname, '..'),
  NodeApiClient,
  unwrap,
  createTurnCollector,
  discoverDshLaunchToken,
  createAntigravityCli,
  normalizeAntigravityCliConfig,
  getCreditOverview,
  getModelListWithRates,
}).catch((error) => {
  console.error('[bridge] 启动失败:', error);
  process.exit(1);
});
