import { mkdirSync } from 'node:fs';
import { buildRunnerApp } from './app';
import { loadRunnerConfig } from './config';

const config = loadRunnerConfig();
mkdirSync(config.rootDir, { recursive: true, mode: 0o700 });

const { app } = await buildRunnerApp({
  config,
  logger: { level: process.env.RUNNER_LOG_LEVEL?.trim() || 'info' },
});

if (config.driver === 'mock') {
  app.log.warn(
    'RUNNER_DRIVER=mock：运行器不提供隔离，仅用于本地开发与测试；生产主机请使用 bwrap',
  );
}

await app.listen({ host: config.host, port: config.port });
app.log.info(
  { host: config.host, port: config.port, driver: config.driver, capacity: config.capacity },
  'sandbox runner listening',
);

let shuttingDown = false;
const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, 'shutting down runner');
  await app.close();
  process.exit(0);
};

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
