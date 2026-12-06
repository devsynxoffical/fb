import cron from 'node-cron';
import { config } from './config.js';
import { createRun, finishRun, getSetting } from './db.js';
import { AuthRequiredError, runFetchCycle } from './fetcher.js';

let cronTask = null;
let isRunning = false;
let currentMessage = 'Idle';
let lastRunAt = null;
let lastStatus = 'idle';

export function getWorkerState() {
  return {
    enabled: config.workerEnabled,
    isRunning,
    currentMessage,
    lastRunAt,
    lastStatus,
    pollIntervalMinutes: config.pollIntervalMinutes,
  };
}

export async function triggerScan(source = 'manual') {
  if (isRunning) {
    return { skipped: true, reason: 'A scan is already running.' };
  }

  isRunning = true;
  currentMessage = `Starting scan (${source})...`;
  const run = await createRun();

  try {
    const result = await runFetchCycle({
      onProgress: (msg) => {
        currentMessage = msg;
        console.log(`[Worker] ${msg}`);
      },
    });

    lastRunAt = new Date().toISOString();
    lastStatus = result.status;
    currentMessage = `Done: ${result.newLeads} new lead(s) from ${result.postsScanned} post(s) across ${result.groupsChecked} group(s).`;

    await finishRun(run.id, {
      status: result.status,
      groupsChecked: result.groupsChecked,
      postsScanned: result.postsScanned,
      newLeads: result.newLeads,
      errorMessage: result.message || null,
    });

    console.log(`[Worker] ${currentMessage}`);
    return result;
  } catch (err) {
    lastRunAt = new Date().toISOString();
    const status = err instanceof AuthRequiredError ? 'needs_auth' : 'error';
    lastStatus = status;
    currentMessage = `${status.toUpperCase()}: ${err.message}`;

    await finishRun(run.id, {
      status,
      errorMessage: err.message,
    });

    console.error(`[Worker] Scan failed (${status}):`, err.message);
    return { status, error: err.message };
  } finally {
    isRunning = false;
  }
}

export async function startScheduler() {
  if (!config.workerEnabled) {
    console.log('[Scheduler] Worker disabled via WORKER_ENABLED=false');
    return;
  }

  const savedInterval = Number(await getSetting('poll_interval_minutes'));
  const minutes = Math.max(2, savedInterval || config.pollIntervalMinutes);
  const expression = `*/${minutes} * * * *`;

  if (cronTask) {
    cronTask.stop();
  }

  cronTask = cron.schedule(expression, () => {
    triggerScan('cron').catch((err) => console.error('[Scheduler] Cron error:', err));
  });

  console.log(`[Scheduler] Scheduled automatic group fetch every ${minutes} minute(s) (${expression})`);
}

export function stopScheduler() {
  if (cronTask) {
    cronTask.stop();
    cronTask = null;
  }
}
