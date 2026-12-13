/**
 * VS Code Tasks Sidecar 进程入口。
 * 由 Antigravity App 按 sidecar.json 自动拉起并托管生命周期；
 * 收到宿主终止信号时负责优雅清理所有已启动的业务子进程组。
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProcessManager } from '../../lib/process-manager.mjs';
import { clearRuntimeInfo, resolveLogDir, writeRuntimeInfo } from '../../lib/runtime-bridge.mjs';
import { startSidecarServer } from '../../lib/server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const uiHtmlPath = join(__dirname, 'ui', 'index.html');

const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('[agy-run] 无效的 ANTIGRAVITY_SIDECAR_WEB_PORT');
  process.exit(1);
}

const manager = new ProcessManager({ logDir: resolveLogDir() });
const token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
const { port: boundPort, close } = await startSidecarServer({
  manager,
  uiHtmlPath,
  port,
  token,
});

writeRuntimeInfo({ port: boundPort, token, pid: process.pid });
console.log(`[agy-run] sidecar listening on 127.0.0.1:${boundPort}`);

let shuttingDown = false;
async function handleShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[agy-run] received ${signal}, cleaning up running tasks...`);
  try {
    clearRuntimeInfo(process.pid);
    await manager.shutdown();
    await close();
  } finally {
    process.exit(0);
  }
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    void handleShutdown(sig);
  });
}
