const { execFileSync } = require('child_process');

const targetProcesses = [
  'pdm-aria2c',
  'pdm-yt-dlp',
  'pdm-ffmpeg',
  'PurrfectDownloadManager',
];

const GRACE_PERIOD_MS = 500;
const POLL_INTERVAL_MS = 100;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function runPkill(args) {
  try {
    execFileSync('pkill', args, { stdio: 'ignore' });
    return { matched: true, missingTool: false };
  } catch (err) {
    // pkill exits 1 when no processes matched.
    if (err && err.status === 1) {
      return { matched: false, missingTool: false };
    }
    if (err && err.code === 'ENOENT') {
      return { matched: false, missingTool: true };
    }
    throw err;
  }
}

function isProcessRunning(baseArgs) {
  try {
    execFileSync('pkill', ['-0', ...baseArgs], { stdio: 'ignore' });
    return true;
  } catch (err) {
    if (err && err.status === 1) {
      return false;
    }
    throw err;
  }
}

function terminateProcesses(processes = targetProcesses) {
  const userScope = typeof process.getuid === 'function' ? ['-u', String(process.getuid())] : [];
  let hadError = false;

  console.log('Terminating lingering background processes...');

  for (const proc of processes) {
    const baseArgs = [...userScope, '-x', proc];
    try {
      const termResult = runPkill(['-TERM', ...baseArgs]);
      if (termResult.missingTool) {
        console.warn('[WARN] pkill command not found; skipping process cleanup.');
        return;
      }
      if (!termResult.matched) {
        continue;
      }

      const deadline = Date.now() + GRACE_PERIOD_MS;
      while (Date.now() < deadline && isProcessRunning(baseArgs)) {
        sleepSync(POLL_INTERVAL_MS);
      }

      if (isProcessRunning(baseArgs)) {
        console.log(`[INFO] ${proc} did not exit after SIGTERM; sending SIGKILL.`);
        runPkill(['-KILL', ...baseArgs]);
      }
    } catch (err) {
      hadError = true;
      console.error(`[ERROR] Failed to terminate ${proc}: ${err.message}`);
    }
  }

  if (hadError) {
    process.exitCode = 1;
    return;
  }

  console.log('Clean complete. Safe to build!');
}

if (require.main === module) {
  terminateProcesses();
}

module.exports = { terminateProcesses };
