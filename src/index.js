import { config } from './config.js';
import { closeDb, initDb } from './db.js';
import { startScheduler, stopScheduler } from './scheduler.js';
import { createApp } from './server.js';

async function main() {
  await initDb();
  const app = createApp();

  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(`[Server] FB Lead Flow running on http://0.0.0.0:${config.port}`);
  });

  await startScheduler();

  const shutdown = async (signal) => {
    console.log(`[Server] Received ${signal}, shutting down...`);
    stopScheduler();
    server.close(async () => {
      await closeDb();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[Fatal]', err);
  process.exit(1);
});
