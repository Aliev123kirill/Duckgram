import {spawn, spawnSync} from 'child_process';
import {existsSync} from 'fs';
import http from 'http';
import path from 'path';
import {createRequire} from 'module';
import {fileURLToPath} from 'url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const DEV_PORT = 8080;
const DEV_URL = `http://localhost:${DEV_PORT}`;
const VITE_BIN = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');

function log(...args) {
  console.log('[duckgram-dev]', ...args);
}

function runPnpmInstall() {
  log('pnpm install...');
  const result = spawnSync('pnpm', ['install'], {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });
  if(result.error) {
    console.error('[duckgram-dev] не удалось запустить pnpm:', result.error.message);
    process.exit(1);
  }
  if(result.status !== 0) {
    console.error('[duckgram-dev] pnpm install завершился с кодом', result.status);
    process.exit(result.status || 1);
  }
}

function waitForServer(url, timeoutMs, viteProcess) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;

    const finish = (error) => {
      if(done) return;
      done = true;
      if(timer) clearTimeout(timer);
      if(error) reject(error);
      else resolve();
    };

    const onExit = (code, signal) => {
      finish(new Error(`Vite завершился раньше времени (code=${code}, signal=${signal})`));
    };
    viteProcess.once('exit', onExit);

    const probe = () => {
      if(done) return;
      const req = http.get(url, (res) => {
        res.resume();
        res.on('end', () => {
          viteProcess.removeListener('exit', onExit);
          finish();
        });
      });
      req.on('error', () => {
        if(Date.now() - startedAt >= timeoutMs) {
          viteProcess.removeListener('exit', onExit);
          finish(new Error(`Vite не ответил за ${Math.round(timeoutMs / 1000)} с (${url})`));
          return;
        }
        timer = setTimeout(probe, 250);
      });
      req.setTimeout(1000, () => req.destroy());
    };

    probe();
  });
}

function stopProcess(child) {
  if(!child || child.exitCode !== null || child.killed) return;
  try {
    if(process.platform === 'win32' && child.pid) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {stdio: 'ignore'});
    } else {
      child.kill('SIGTERM');
    }
  } catch(e) {}
}

async function main() {
  if(!existsSync(path.join(root, 'node_modules', '.modules.yaml'))) {
    runPnpmInstall();
  }

  if(!existsSync(VITE_BIN)) {
    console.error('[duckgram-dev] не найден Vite:', VITE_BIN);
    console.error('[duckgram-dev] выполните pnpm install');
    process.exit(1);
  }

  log(`запуск Vite на ${DEV_URL}...`);
  const vite = spawn(process.execPath, [VITE_BIN, '--port', String(DEV_PORT), '--strictPort'], {
    cwd: root,
    stdio: 'inherit',
    env: {...process.env, NODE_ENV: 'development'}
  });

  let electron = null;
  let stopping = false;
  const stopAll = (code) => {
    if(stopping) return;
    stopping = true;
    stopProcess(electron);
    stopProcess(vite);
    process.exit(code ?? 0);
  };

  process.on('SIGINT', () => stopAll(0));
  process.on('SIGTERM', () => stopAll(0));
  process.on('exit', () => stopProcess(vite));

  vite.on('exit', (code, signal) => {
    if(!stopping && !electron) {
      console.error(`[duckgram-dev] Vite остановился (code=${code}, signal=${signal})`);
      stopAll(code || 1);
    }
  });

  try {
    await waitForServer(DEV_URL, 120000, vite);
  } catch(e) {
    console.error('[duckgram-dev]', e.message);
    stopAll(1);
    return;
  }

  if(stopping) return;

  const electronPath = require('electron');
  log('запуск Electron...');
  electron = spawn(electronPath, ['.'], {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      DUCKGRAM_DEV_URL: DEV_URL,
      DUCKGRAM_SKIP_FIX: '1',
      DUCKGRAM_NO_SW: '1'
    }
  });

  electron.on('exit', (code, signal) => {
    log(`Electron завершился (code=${code}, signal=${signal})`);
    stopAll(code ?? 0);
  });

  electron.on('error', (error) => {
    console.error('[duckgram-dev] не удалось запустить Electron:', error.message);
    stopAll(1);
  });
}

main().catch((error) => {
  console.error('[duckgram-dev] ошибка:', error);
  process.exit(1);
});
