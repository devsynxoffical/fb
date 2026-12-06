import { closeDb, initDb } from './db.js';
import { triggerScan } from './scheduler.js';

async function main() {
  await initDb();
  const result = await triggerScan('cli');
  console.log('[RunOnce] Result:', JSON.stringify(result, null, 2));
  await closeDb();
}

main().catch(async (err) => {
  console.error(err);
  await closeDb();
  process.exit(1);
});
