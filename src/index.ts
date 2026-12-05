import http from 'node:http';
import path from 'node:path';
import { ConfigStore } from './config/schema.ts';
import { CallDatabase } from './db/store.ts';
import { CallManager } from './triggers/callManager.ts';
import { LocalWsHub } from './server/wsHub.ts';
import {
  STRICT_LOOPBACK_HOST,
  assertLoopbackHost,
  createRequestHandler,
} from './server/routes.ts';

async function main(): Promise<void> {
  const repoRoot = process.cwd();
  const runtimeDir = path.join(repoRoot, 'runtime');
  const workspaceDir = path.join(runtimeDir, 'agy-workspace');
  const webDir = path.join(repoRoot, 'web');

  const host = process.env.HOST ?? STRICT_LOOPBACK_HOST;
  assertLoopbackHost(host);
  const port = Number(process.env.PORT ?? 4321);

  const configStore = new ConfigStore(runtimeDir);
  const db = new CallDatabase(path.join(runtimeDir, 'assistant.db'));

  let wsHub: LocalWsHub | null = null;
  const callManager = new CallManager({
    repoRoot,
    runtimeDir,
    workspaceDir,
    configStore,
    db,
    broadcast: (event, payload) => {
      wsHub?.broadcast(event, payload);
    },
  });

  const handler = createRequestHandler({
    webDir,
    configStore,
    db,
    callManager,
  });

  const server = http.createServer((req, res) => {
    void handler(req, res);
  });

  wsHub = new LocalWsHub(server, (ws) => {
    wsHub?.sendTo(ws, 'status', callManager.getSnapshot());
  });

  server.listen(port, STRICT_LOOPBACK_HOST, () => {
    console.log('============================================================');
    console.log('📞 gemini-call-assist 本机控制台已启动（纯本地第一期）');
    console.log(`🌐 浏览器打开: http://${STRICT_LOOPBACK_HOST}:${port}`);
    console.log('🔒 网络安全边界: 仅监听 127.0.0.1 本地回环，零外部入站端口');
    console.log('============================================================');
  });

  const shutdown = () => {
    console.log('\n⏹️ 正在安全关闭服务与释放防休眠/预热实例...');
    callManager.shutdown();
    wsHub?.close();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err: unknown) => {
  console.error('❌ 启动失败:', err);
  process.exit(1);
});
