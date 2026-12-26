// TealBridge（青桥）客户端 · pure-agy 入口（共享服务引擎已统一至 packages/core/client/server-core.mjs）
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startClientServer } from '../../packages/core/client/server-core.mjs';
import { createDiagnostics } from './diagnostics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
startClientServer({ edition: 'agy', hereDir: HERE, createDiagnostics });
