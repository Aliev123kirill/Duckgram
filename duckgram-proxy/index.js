'use strict';

/**
 * Локальная страница настройки проксирования для Duckgram.
 *
 * Здесь живут две вещи:
 *   1. старый способ — мост WebSocket -> MTProto TCP, который подключает
 *      Duckgram к внешнему (или локальному) MTProto-прокси;
 *   2. встроенный TgWsProxy — локальный MTProto-прокси, который сам ходит в
 *      Telegram по WebSocket. Он запускается вместе с Duckgram, работает в
 *      фоне и не создаёт собственный трей, окно или первый запуск.
 *
 * main.js вызывает только:
 *   prepare()            — поднять TgWsProxy и мост, сбросить кэш;
 *   handleRequest(...)   — отдать страницу / API / пропатченный worker;
 *   setBaseUrl(url)      — сообщить адрес локального сервера приложения;
 *   openWindow(tab)      — открыть страницу (tab = 'tgws' | 'external');
 *   autoOpenIfNeeded()   — показать страницу при старте, пока прокси не включён;
 *   shutdown()           — погасить дочерний TgWsProxy перед выходом.
 */

const {app, BrowserWindow, dialog, shell, session} = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const net = require('net');
const {spawn} = require('child_process');

const {createBridge, probeTcp, probeWs, normalizeSecret} = require('./bridge');

const APP_ROOT = path.join(__dirname, '..');
const DIST_DIR = path.join(APP_ROOT, 'dist');
const PAGE_FILE = path.join(__dirname, 'page.html');
const TGWS_DIR = path.join(APP_ROOT, 'tgws');
const TGWS_EXE = path.join(TGWS_DIR, 'TgWsProxyHeadless.exe');

// * tweb использует один и тот же worker и для обычного WS, и для MTProxy.
// * В сборке Duckgram обе функции-заглушки возвращают null — это и есть
// * точка расширения: Fe() = секрет прокси, Ie() = адрес транспорта.
const WORKER_STUB = 'function Fe(){return null}function Ie(e,t,n){return null}';

const DEFAULT_DC_IP = ['2:149.154.167.220', '4:149.154.167.220'];

const DEFAULT_TGWS = {
  enabled: true,
  autoStart: true,
  host: '127.0.0.1',
  port: 1080,
  secret: '',
  dc_ip: DEFAULT_DC_IP.slice(),
  verbose: false,
  log_max_mb: 5,
  buf_kb: 256,
  pool_size: 4,
  cfproxy: true,
  h2: true,
  cfproxy_user_domain_enabled: false,
  cfproxy_user_domain: [],
  cfproxy_worker_enabled: false,
  cfproxy_worker_domain: [],
  force_test_dc: false,
  no_secure: false,
  fake_tls_domain: '',
  proxy_protocol: false
};

const DEFAULT_EXTERNAL = {
  host: '127.0.0.1',
  port: 1443,
  secret: ''
};

const DEFAULTS = {
  enabled: true,
  mode: 'tgws',
  wsPort: 14444,
  autoOpen: true,
  // * Префикс, который Duckgram присылает перед MTProto-хендшейком.
  // * Обычный Telegram его не знает, поэтому gatekeeper закрывает соединение.
  gateToken: '',
  external: DEFAULT_EXTERNAL,
  tgws: DEFAULT_TGWS
};

// * Размер префикса gatekeeper (16 случайных байт в hex = 32 символа).
const GATE_PREFIX_BYTES = 16;

let bridge = null;
let bridgePort = 0;
let baseUrl = '';
let proxyWindow = null;
let busy = Promise.resolve();
const events = [];

let tgwsProcess = null;
let tgwsLastError = '';
let tgwsStartedAt = 0;
let tgwsStopRequested = false;
let tgwsRestartTimer = null;
let appQuitting = false;
let tgwsInternalPort = 0;
let gateServer = null;
let gateSocketSet = new Set();
let gateTokenBuf = null;
let logBuffer = [];
let logFlushTimer = null;
const LOG_FILE_MAX = 2 * 1024 * 1024;
let gateRejectAt = 0;
let gateRejectCount = 0;

function log(message) {
  const line = new Date().toISOString().slice(11, 19) + ' ' + message;
  events.push(line);
  if(events.length > 120) {
    events.shift();
  }
  logBuffer.push(line);
  if(logBuffer.length > 400) {
    logBuffer.splice(0, logBuffer.length - 400);
  }
  if(!logFlushTimer) {
    logFlushTimer = setTimeout(flushLog, 400);
    if(logFlushTimer.unref) {
      logFlushTimer.unref();
    }
  }
}

function logFilePath() {
  return path.join(app.getPath('userData'), 'duckgram-proxy.log');
}

function rotateLogIfNeeded(file) {
  try {
    const stat = fs.statSync(file);
    if(stat.size > LOG_FILE_MAX) {
      const old = file + '.1';
      try { fs.unlinkSync(old); } catch(e) {}
      try { fs.renameSync(file, old); } catch(e) {}
    }
  } catch(e) {}
}

function flushLog() {
  logFlushTimer = null;
  if(!logBuffer.length) {
    return;
  }
  const text = logBuffer.join('\n') + '\n';
  logBuffer = [];
  try {
    const file = logFilePath();
    rotateLogIfNeeded(file);
    fs.appendFile(file, text, () => {});
  } catch(e) {}
}

function flushLogSync() {
  if(logFlushTimer) {
    clearTimeout(logFlushTimer);
    logFlushTimer = null;
  }
  if(!logBuffer.length) {
    return;
  }
  const text = logBuffer.join('\n') + '\n';
  logBuffer = [];
  try {
    const file = logFilePath();
    rotateLogIfNeeded(file);
    fs.appendFileSync(file, text);
  } catch(e) {}
}

function configPath() {
  return path.join(app.getPath('userData'), 'duckgram-proxy.json');
}

function tgwsConfigPath() {
  return path.join(app.getPath('userData'), 'tgws-config.json');
}

function tgwsLogPath() {
  return path.join(app.getPath('userData'), 'tgws-proxy.log');
}

function tgwsStatusPath() {
  return path.join(app.getPath('userData'), 'tgws-status.json');
}

function legacyTgwsConfigPath() {
  return path.join(app.getPath('appData'), 'TgWsProxy', 'config.json');
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch(e) {
    return fallback;
  }
}

function writeJsonFile(file, data) {
  const target = String(file);
  const temp = target + '.tmp';
  try {
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(temp, target);
    return true;
  } catch(e) {
    try { fs.unlinkSync(temp); } catch(e2) {}
    return false;
  }
}

function makeSecret() {
  return crypto.randomBytes(16).toString('hex');
}

function isSecret(value) {
  return !!normalizeSecret(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function coerceList(value) {
  if(Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  return String(value || '')
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeDcList(value) {
  if(Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  return String(value || '')
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function readLegacyTgwsConfig() {
  const raw = readJsonFile(legacyTgwsConfigPath(), null);
  if(!raw || typeof raw !== 'object') {
    return null;
  }
  return raw;
}

function looksLikeLegacyTgws(raw, legacy) {
  if(!raw || typeof raw !== 'object') {
    return false;
  }
  if(!legacy) {
    return false;
  }
  const host = String(raw.host || '');
  const port = Number(raw.port) || 0;
  return (host === '127.0.0.1' || host === 'localhost' || host === '') &&
    (port === Number(legacy.port) || port === 1080);
}

function normalizeConfig(raw, firstRun) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const config = clone(DEFAULTS);
  config.external = Object.assign({}, DEFAULT_EXTERNAL);
  config.tgws = Object.assign({}, DEFAULT_TGWS, {dc_ip: DEFAULT_DC_IP.slice()});
  config.servedSignature = source.servedSignature;
  config.gateToken = /^[0-9a-f]{32}$/i.test(String(source.gateToken || ''))
    ? String(source.gateToken).toLowerCase()
    : crypto.randomBytes(GATE_PREFIX_BYTES).toString('hex');

  const legacy = readLegacyTgwsConfig();

  // * новые поля
  if(source.external && typeof source.external === 'object') {
    for(const key of ['host', 'port', 'secret']) {
      if(source.external[key] !== undefined) {
        config.external[key] = source.external[key];
      }
    }
  }

  if(source.tgws && typeof source.tgws === 'object') {
    for(const key of Object.keys(DEFAULT_TGWS)) {
      if(source.tgws[key] !== undefined) {
        config.tgws[key] = source.tgws[key];
      }
    }
  } else if(legacy) {
    // * миграция со старым отдельным TgWsProxy: забираем его настройки,
    // * но трей и первый запуск больше не нужны.
    for(const key of Object.keys(DEFAULT_TGWS)) {
      if(legacy[key] !== undefined) {
        config.tgws[key] = legacy[key];
      }
    }
    config.tgws.enabled = true;
    config.tgws.autoStart = true;
  }

  // * старый формат duckgram-proxy.json: host/port/secret на верхнем уровне.
  // * Если он совпадает с отдельным TgWsProxy — это не «мой внешний прокси»,
  // * а как раз локальный TgWsProxy, поэтому переносим значения туда.
  const topLevel = {
    host: source.host,
    port: source.port,
    secret: source.secret
  };
  if(topLevel.host !== undefined || topLevel.port !== undefined || topLevel.secret !== undefined) {
    const target = looksLikeLegacyTgws(source, legacy) || source.tgws ? config.tgws : config.external;
    if(target === config.tgws && !source.tgws) {
      if(topLevel.host !== undefined) config.tgws.host = topLevel.host;
      if(topLevel.port !== undefined) config.tgws.port = topLevel.port;
      if(topLevel.secret !== undefined) config.tgws.secret = topLevel.secret;
    } else if(!source.external) {
      if(topLevel.host !== undefined) config.external.host = topLevel.host;
      if(topLevel.port !== undefined) config.external.port = topLevel.port;
      if(topLevel.secret !== undefined) config.external.secret = topLevel.secret;
    }
  }

  if(source.mode === 'external' || source.mode === 'tgws') {
    config.mode = source.mode;
  } else if(source.tgws || looksLikeLegacyTgws(source, legacy)) {
    config.mode = 'tgws';
  } else if(source.host !== undefined || source.port !== undefined || source.secret !== undefined) {
    config.mode = 'external';
  } else {
    config.mode = 'tgws';
  }

  config.enabled = source.enabled === undefined ? true : !!source.enabled;
  config.wsPort = Number(source.wsPort) || Number(DEFAULTS.wsPort);
  config.autoOpen = source.autoOpen === undefined ? true : !!source.autoOpen;

  config.external.host = String(config.external.host || '127.0.0.1').trim() || '127.0.0.1';
  config.external.port = Number(config.external.port) || Number(DEFAULT_EXTERNAL.port);
  config.external.secret = String(config.external.secret || '').trim();

  config.tgws.host = String(config.tgws.host || '127.0.0.1').trim() || '127.0.0.1';
  config.tgws.port = Number(config.tgws.port) || Number(DEFAULT_TGWS.port);
  config.tgws.secret = String(config.tgws.secret || '').trim();
  config.tgws.dc_ip = normalizeDcList(config.tgws.dc_ip);
  if(!config.tgws.dc_ip.length) {
    config.tgws.dc_ip = DEFAULT_DC_IP.slice();
  }
  config.tgws.cfproxy_user_domain = coerceList(config.tgws.cfproxy_user_domain);
  config.tgws.cfproxy_worker_domain = coerceList(config.tgws.cfproxy_worker_domain);
  config.tgws.fake_tls_domain = String(config.tgws.fake_tls_domain || '').trim();

  if(!isSecret(config.tgws.secret)) {
    config.tgws.secret = makeSecret();
  }

  // * верхний уровень всегда отражает активный способ — так его видят
  // * старые части кода и статус.
  const active = effectiveTarget(config);
  config.host = active.host;
  config.port = active.port;
  config.secret = active.secret;
  config.firstRun = !!firstRun;

  return config;
}

function loadConfig() {
  const file = configPath();
  const exists = fs.existsSync(file);
  const raw = exists ? readJsonFile(file, {}) : {};
  const config = normalizeConfig(raw, !exists);
  // * gateToken генерируется при первом запуске/обновлении — его обязательно
  // * нужно сохранить, иначе каждый loadConfig() вернёт новый токен и
  // * мост с gatekeeper не сойдутся.
  const rawToken = String((raw && raw.gateToken) || '').toLowerCase();
  const rawTgwsSecret = raw && raw.tgws && typeof raw.tgws === 'object' ? String(raw.tgws.secret || '').trim() : '';
  if(!exists || !fs.existsSync(file) || rawToken !== config.gateToken || rawTgwsSecret !== String(config.tgws.secret || '').trim()) {
    saveConfig(config);
  }
  return config;
}

function saveConfig(config) {
  const copy = clone(config);
  copy.mode = copy.mode === 'external' ? 'external' : 'tgws';
  copy.external = Object.assign({}, DEFAULT_EXTERNAL, copy.external || {});
  copy.tgws = Object.assign({}, DEFAULT_TGWS, {dc_ip: DEFAULT_DC_IP.slice()}, copy.tgws || {});
  copy.tgws.dc_ip = normalizeDcList(copy.tgws.dc_ip);
  copy.tgws.cfproxy_user_domain = coerceList(copy.tgws.cfproxy_user_domain);
  copy.tgws.cfproxy_worker_domain = coerceList(copy.tgws.cfproxy_worker_domain);
  copy.external.host = String(copy.external.host || '127.0.0.1').trim() || '127.0.0.1';
  copy.external.port = Number(copy.external.port) || Number(DEFAULT_EXTERNAL.port);
  copy.external.secret = String(copy.external.secret || '').trim();
  copy.tgws.host = String(copy.tgws.host || '127.0.0.1').trim() || '127.0.0.1';
  copy.tgws.port = Number(copy.tgws.port) || Number(DEFAULT_TGWS.port);
  copy.tgws.secret = String(copy.tgws.secret || '').trim();
  if(!isSecret(copy.tgws.secret)) {
    copy.tgws.secret = makeSecret();
  }
  copy.gateToken = /^[0-9a-f]{32}$/i.test(String(copy.gateToken || ''))
    ? String(copy.gateToken).toLowerCase()
    : crypto.randomBytes(GATE_PREFIX_BYTES).toString('hex');
  const active = effectiveTarget(copy);
  copy.host = active.host;
  copy.port = active.port;
  copy.secret = active.secret;
  delete copy.firstRun;
  return writeJsonFile(configPath(), copy);
}

/** Активная цель моста: встроенный TgWsProxy или старый внешний прокси. */
function effectiveTarget(config) {
  const source = config.mode === 'external' ? config.external : config.tgws;
  return {
    host: String(source.host || '127.0.0.1').trim() || '127.0.0.1',
    port: Number(source.port) || 1443,
    secret: String(source.secret || '').trim()
  };
}

/* --------------------------------------------------------------------------
 * Gatekeeper: пускает к TgWsProxy только Duckgram (или при dev-файле)
 *
 * Пользовательский порт (tgws.port) слушает этот сервер. Он читает первые
 * 16 байт соединения:
 *   - если это наш gate-токен (его присылает только Duckgram/мост) — снимает
 *     его и передаёт остальное внутреннему TgWsProxy;
 *   - если токена нет, но существует секретный файл разработчика — передаёт
 *     соединение как есть (обычный Telegram/любой MTProto-клиент);
 *   - иначе — закрывает соединение.
 *
 * Системные настройки, системный прокси и реестр не используются вообще.
 * ------------------------------------------------------------------------ */

function devUnlockPaths() {
  return [
    path.join(__dirname, 'dev-unlock.key'),
    path.join(APP_ROOT, 'dev-unlock.key'),
    path.join(app.getPath('userData'), 'duckgram-dev-unlock')
  ];
}

function isDevUnlock() {
  for(const file of devUnlockPaths()) {
    try {
      if(fs.statSync(file).isFile()) {
        return true;
      }
    } catch(e) {}
  }
  return false;
}

function findFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function destroyGateSocket(socket) {
  try { socket.destroy(); } catch(e) {}
}

async function stopGate() {
  const server = gateServer;
  gateServer = null;
  gateTokenBuf = null;
  for(const socket of gateSocketSet) {
    destroyGateSocket(socket);
  }
  gateSocketSet.clear();
  if(!server) {
    return;
  }
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if(done) return;
      done = true;
      resolve();
    };
    try {
      if(typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    } catch(e) {}
    try {
      server.close(finish);
    } catch(e) {
      finish();
    }
    setTimeout(finish, 1200);
  });
}

function statusFilePid() {
  const status = readJsonFile(tgwsStatusPath(), null);
  return status && Number(status.pid) ? Number(status.pid) : 0;
}

function runQuiet(file, args) {
  return new Promise((resolve) => {
    let text = '';
    let child;
    try {
      child = spawn(file, args, {windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']});
    } catch(e) {
      return resolve('');
    }
    if(child.stdout) {
      child.stdout.on('data', (chunk) => { text += chunk; });
    }
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(text));
    setTimeout(() => {
      try { child.kill(); } catch(e) {}
      resolve(text);
    }, 3000);
  });
}

/** Если пользовательский порт занят зависшим TgWsProxy — освобождаем его. */
async function releaseStaleTgwsPort(preferredPid) {
  let pid = Number(preferredPid) || 0;
  const current = tgwsProcess && tgwsProcess.pid ? tgwsProcess.pid : 0;
  if(!pid || pid === current) {
    const fromFile = statusFilePid();
    pid = fromFile && fromFile !== current ? fromFile : 0;
  }
  if(!pid || pid === process.pid) {
    return false;
  }
  const info = await runQuiet('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH']);
  if(!/TgWsProxyHeadless\.exe/i.test(info)) {
    return false;
  }
  log('[gate] освобождаю порт от старого TgWsProxy pid ' + pid);
  await runQuiet('taskkill', ['/pid', String(pid), '/f', '/t']);
  await new Promise((resolve) => setTimeout(resolve, 250));
  return true;
}

async function startGate(config, internalPort, stalePid) {
  await stopGate();
  const userPort = Number(config.tgws.port) || 1080;
  const host = String(config.tgws.host || '127.0.0.1').trim() || '127.0.0.1';
  const token = Buffer.from(String(config.gateToken || ''), 'hex');
  if(token.length !== GATE_PREFIX_BYTES) {
    return {ok: false, error: 'неверный gate-токен'};
  }
  gateTokenBuf = token;

  const attempt = () => new Promise((resolve) => {
    const server = net.createServer((socket) => {
      gateSocketSet.add(socket);
      socket.on('close', () => gateSocketSet.delete(socket));
      socket.on('error', () => {});
      socket.setNoDelay(true);

      let decided = false;
      let buffered = Buffer.alloc(0);
      let upstream = null;
      let upstreamReady = false;
      let pending = [];

      const fail = () => {
        destroyGateSocket(socket);
        if(upstream) {
          destroyGateSocket(upstream);
        }
      };

      socket.setTimeout(15000, () => {
        if(!decided) {
          fail();
        }
      });

      const onData = (chunk) => {
        if(decided) {
          if(!upstreamReady) {
            pending.push(chunk);
          }
          return;
        }
        buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
        if(buffered.length < GATE_PREFIX_BYTES) {
          return;
        }
        decided = true;
        socket.setTimeout(0);

        const head = buffered.subarray(0, GATE_PREFIX_BYTES);
        const rest = buffered.subarray(GATE_PREFIX_BYTES);
        const duckgram = crypto.timingSafeEqual(head, token);
        if(!duckgram && !isDevUnlock()) {
          gateRejectCount++;
          const now = Date.now();
          if(now - gateRejectAt > 5000) {
            log('[gate] отклонено подключений на порт ' + userPort + ': ' + gateRejectCount +
              ' (не Duckgram, dev-файла нет)');
            gateRejectAt = now;
            gateRejectCount = 0;
          }
          fail();
          return;
        }

        // * Duckgram: первые 16 байт — наш токен, их снимаем.
        // * Обычный клиент при dev-файле: 16 байт — часть его MTProto init,
        // * поэтому передаём их дальше без изменений.
        const payload = duckgram ? rest : buffered;
        upstream = net.connect({host: '127.0.0.1', port: internalPort});
        upstream.setNoDelay(true);
        upstream.on('connect', () => {
          upstreamReady = true;
          if(payload.length) {
            upstream.write(payload);
          }
          for(const item of pending) {
            upstream.write(item);
          }
          pending = [];
          if(!socket.destroyed) {
            socket.pipe(upstream);
            upstream.pipe(socket);
          }
        });
        upstream.on('error', () => fail());
        upstream.on('close', () => {
          if(!socket.destroyed) {
            destroyGateSocket(socket);
          }
        });
        socket.on('close', () => {
          if(upstream && !upstream.destroyed) {
            destroyGateSocket(upstream);
          }
        });
      };

      socket.on('data', onData);
    });

    server.once('error', (error) => resolve({ok: false, error}));
    server.once('listening', () => resolve({ok: true, server}));
    server.listen(userPort, host);
  });

  let result = await attempt();
  if(!result.ok && result.error && result.error.code === 'EADDRINUSE') {
    if(await releaseStaleTgwsPort(stalePid)) {
      result = await attempt();
    }
  }
  if(!result.ok) {
    const code = result.error && result.error.code ? result.error.code : '';
    return {
      ok: false,
      error: 'не удалось занять порт ' + host + ':' + userPort + (code ? ' (' + code + ')' : '')
    };
  }

  gateServer = result.server;
  result.server.on('error', (error) => log('[gate] сервер: ' + error.message));
  log('[gate] слушает ' + host + ':' + userPort + ' → 127.0.0.1:' + internalPort +
    (isDevUnlock() ? ' (dev-файл найден: обычный MTProto разрешён)' : ''));
  return {ok: true, port: userPort, internalPort};
}

/* --------------------------------------------------------------------------
 * Встроенный TgWsProxy
 * ------------------------------------------------------------------------ */

function tgwsConfigForFile(config, internalPort) {
  const t = config.tgws;
  return {
    host: '127.0.0.1',
    // * TgWsProxy больше не слушает пользовательский порт напрямую: перед ним
    // * стоит gatekeeper, который пускает только Duckgram (или при наличии
    // * секретного файла разработчика — любой MTProto-клиент).
    port: Number(internalPort) || Number(t.port) || 1080,
    secret: normalizeSecret(t.secret) || t.secret,
    dc_ip: normalizeDcList(t.dc_ip),
    verbose: !!t.verbose,
    log_max_mb: Number(t.log_max_mb) || 5,
    buf_kb: Number(t.buf_kb) || 256,
    pool_size: Number.isFinite(Number(t.pool_size)) ? Number(t.pool_size) : 4,
    cfproxy: t.cfproxy !== false,
    h2: t.h2 !== false,
    cfproxy_user_domain_enabled: !!t.cfproxy_user_domain_enabled,
    cfproxy_user_domain: coerceList(t.cfproxy_user_domain),
    cfproxy_worker_enabled: !!t.cfproxy_worker_enabled,
    cfproxy_worker_domain: coerceList(t.cfproxy_worker_domain),
    force_test_dc: !!t.force_test_dc,
    no_secure: !!t.no_secure,
    fake_tls_domain: String(t.fake_tls_domain || '').trim(),
    proxy_protocol: !!t.proxy_protocol
  };
}

function writeTgwsConfig(config, internalPort) {
  return writeJsonFile(tgwsConfigPath(), tgwsConfigForFile(config, internalPort));
}

function tgwsLogTail(maxBytes) {
  try {
    const file = tgwsLogPath();
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - (maxBytes || 48 * 1024));
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      let text = buffer.toString('utf8');
      if(start > 0 && text.includes('\n')) {
        text = text.slice(text.indexOf('\n') + 1);
      }
      return text.trim();
    } finally {
      fs.closeSync(fd);
    }
  } catch(e) {
    return '';
  }
}

function lastLogLine(text) {
  const lines = String(text || '').trim().split(/\r?\n/).filter(Boolean);
  return lines.length ? lines[lines.length - 1].slice(0, 320) : '';
}

function tgwsStatusSync() {
  const config = loadConfig();
  const t = config.tgws;
  const statusFile = readJsonFile(tgwsStatusPath(), null);
  const managed = !!(tgwsProcess && tgwsProcess.exitCode === null);
  return {
    enabled: !!t.enabled,
    autoStart: t.autoStart !== false,
    managed,
    pid: managed ? tgwsProcess.pid : (statusFile && statusFile.pid) || 0,
    host: t.host,
    port: Number(t.port) || 1080,
    internalPort: tgwsInternalPort || 0,
    gateRunning: !!(gateServer && gateServer.listening),
    devUnlock: isDevUnlock(),
    secret: t.secret,
    version: (statusFile && statusFile.version) || '',
    lastError: tgwsLastError,
    logFile: tgwsLogPath(),
    exe: TGWS_EXE,
    statusFile: tgwsStatusPath(),
    startedAt: tgwsStartedAt
  };
}

async function tgwsStatus() {
  const info = tgwsStatusSync();
  const gateReachable = await tcpReachable(info.host, info.port, 450);
  const internalReachable = info.internalPort
    ? await tcpReachable('127.0.0.1', info.internalPort, 350)
    : false;
  info.gateRunning = !!(info.gateRunning && gateReachable);
  info.internalRunning = internalReachable;
  info.running = info.gateRunning && internalReachable;
  if(info.internalRunning && !info.managed) {
    info.externalProcess = true;
  }
  return info;
}

function scheduleTgwsRestart() {
  if(appQuitting || tgwsStopRequested || tgwsRestartTimer) {
    return;
  }
  const config = loadConfig();
  if(!config.tgws.enabled || config.tgws.autoStart === false) {
    return;
  }
  tgwsRestartTimer = setTimeout(() => {
    tgwsRestartTimer = null;
    if(appQuitting || tgwsStopRequested) {
      return;
    }
    log('[tgws] перезапуск после аварийного завершения');
    startTgws(loadConfig()).catch((error) => {
      tgwsLastError = error.message;
      log('[tgws] перезапуск не удался: ' + error.message);
    });
  }, 3000);
  if(tgwsRestartTimer.unref) {
    tgwsRestartTimer.unref();
  }
}

async function pickInternalPort(userPort) {
  for(let attempt = 0; attempt < 12; ++attempt) {
    let port = 0;
    try {
      port = await findFreeLoopbackPort();
    } catch(e) {
      port = 20000 + Math.floor(Math.random() * 30000);
    }
    if(port && port !== userPort) {
      return port;
    }
  }
  return userPort === 1080 ? 1081 : 1080;
}

async function startTgwsInner(configArg, options) {
  const opts = options || {};
  const config = configArg || loadConfig();
  const t = config.tgws;
  if(!t.enabled && !opts.force) {
    await stopGate();
    return {ok: false, error: '«Дональд Фикс» выключен в настройках'};
  }
  if(!isSecret(t.secret)) {
    return {ok: false, error: 'секрет «Дональд Фикс» должен быть 32 hex-символа'};
  }
  if(!fs.existsSync(TGWS_EXE)) {
    return {ok: false, error: 'не найден ' + TGWS_EXE};
  }

  // * запоминаем pid старого TgWsProxy до того, как новый перезапишет status-файл
  const stalePid = statusFilePid();
  const userPort = Number(t.port) || 1080;
  const internalPort = await pickInternalPort(userPort);
  tgwsInternalPort = internalPort;

  const already = await tcpReachable('127.0.0.1', internalPort, 400);
  if(already) {
    if(tgwsProcess && tgwsProcess.exitCode === null) {
      const gate = await startGate(config, internalPort, stalePid);
      if(!gate.ok) {
        tgwsLastError = gate.error;
        log('[gate] ' + gate.error);
        return {ok: false, error: gate.error};
      }
      return {ok: true, already: true, managed: true, port: userPort, internalPort, gate: true};
    }
    const probe = await probeTcp({
      host: '127.0.0.1',
      port: internalPort,
      secret: t.secret,
      dcId: 2,
      timeout: 5000
    });
    if(probe.ok) {
      log('[tgws] уже слушает 127.0.0.1:' + internalPort + ' (внешний процесс)');
      const gate = await startGate(config, internalPort, stalePid);
      if(!gate.ok) {
        tgwsLastError = gate.error;
        log('[gate] ' + gate.error);
        return {ok: false, error: gate.error};
      }
      return {ok: true, already: true, managed: false, port: userPort, internalPort, gate: true};
    }
    return {
      ok: false,
      error: 'внутренний порт ' + internalPort + ' занят, но прокси не отвечает: ' + (probe.error || 'нет ответа')
    };
  }

  if(tgwsProcess) {
    await stopTgws();
  }
  await stopGate();

  tgwsLastError = '';
  tgwsStopRequested = false;
  if(tgwsRestartTimer) {
    clearTimeout(tgwsRestartTimer);
    tgwsRestartTimer = null;
  }

  if(!writeTgwsConfig(config, internalPort)) {
    return {ok: false, error: 'не удалось записать конфиг «Дональд Фикс»'};
  }
  try { fs.unlinkSync(tgwsStatusPath()); } catch(e) {}

  let child;
  try {
    child = spawn(TGWS_EXE, [
      '--config', tgwsConfigPath(),
      '--log-file', tgwsLogPath(),
      '--status-file', tgwsStatusPath(),
      '--parent-pid', String(process.pid)
    ], {
      cwd: TGWS_DIR,
      windowsHide: true,
      stdio: 'ignore'
    });
  } catch(error) {
    tgwsLastError = error.message;
    return {ok: false, error: error.message};
  }

  tgwsProcess = child;
  tgwsStartedAt = Date.now();
  log('[tgws] запущен ' + TGWS_EXE + ' (pid ' + child.pid + ', внутренний порт ' + internalPort + ')');

  child.on('error', (error) => {
    tgwsLastError = 'не удалось запустить «Дональд Фикс»: ' + error.message;
    log('[tgws] ' + tgwsLastError);
  });

  child.on('exit', (code, signal) => {
    if(tgwsProcess === child) {
      tgwsProcess = null;
    }
    if(appQuitting || tgwsStopRequested) {
      return;
    }
    const tail = lastLogLine(tgwsLogTail(8000));
    tgwsLastError = '«Дональд Фикс» завершился (код ' + code + (signal ? ', ' + signal : '') + ')' +
      (tail ? ': ' + tail : '');
    log('[tgws] ' + tgwsLastError);
    scheduleTgwsRestart();
  });

  const deadline = Date.now() + 15000;
  let listening = false;
  while(Date.now() < deadline) {
    if(await tcpReachable('127.0.0.1', internalPort, 400)) {
      listening = true;
      break;
    }
    if(child.exitCode !== null) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  if(!listening) {
    const tail = lastLogLine(tgwsLogTail(16000));
    tgwsLastError = '«Дональд Фикс» не начал слушать 127.0.0.1:' + internalPort +
      (tail ? ': ' + tail : '');
    log('[tgws] ' + tgwsLastError);
    await stopTgws();
    return {ok: false, error: tgwsLastError};
  }

  const statusFile = readJsonFile(tgwsStatusPath(), null);
  log('[tgws] слушает 127.0.0.1:' + internalPort + ', pid ' + child.pid +
    (statusFile && statusFile.version ? ', версия ' + statusFile.version : ''));

  const gate = await startGate(config, internalPort, stalePid);
  if(!gate.ok) {
    tgwsLastError = gate.error;
    log('[gate] ' + gate.error);
    return {ok: false, error: gate.error, port: userPort, internalPort, pid: child.pid};
  }

  return {
    ok: true,
    path: TGWS_EXE,
    port: userPort,
    internalPort,
    gate: true,
    pid: child.pid,
    version: (statusFile && statusFile.version) || ''
  };
}

let tgwsStartPromise = null;
function startTgws(configArg, options) {
  if(tgwsStartPromise) {
    return tgwsStartPromise;
  }
  tgwsStartPromise = startTgwsInner(configArg, options).then(
    (result) => {
      tgwsStartPromise = null;
      return result;
    },
    (error) => {
      tgwsStartPromise = null;
      throw error;
    }
  );
  return tgwsStartPromise;
}

async function stopTgws() {
  tgwsStopRequested = true;
  if(tgwsRestartTimer) {
    clearTimeout(tgwsRestartTimer);
    tgwsRestartTimer = null;
  }
  await stopGate();
  const child = tgwsProcess;
  tgwsProcess = null;
  if(!child) {
    try { fs.unlinkSync(tgwsStatusPath()); } catch(e) {}
    return {ok: true, already: true};
  }

  const pid = child.pid;
  log('[tgws] остановка pid ' + pid);
  try { child.kill(); } catch(e) {}

  const exited = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if(settled) return;
      settled = true;
      resolve(value);
    };
    if(child.exitCode !== null) {
      return finish(true);
    }
    child.once('exit', () => finish(true));
    setTimeout(() => finish(false), 2000);
  });

  if(!exited && pid) {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/f', '/t'], {
        windowsHide: true,
        stdio: 'ignore'
      });
      killer.on('error', () => {});
    } catch(e) {}
  }

  try { fs.unlinkSync(tgwsStatusPath()); } catch(e) {}
  return {ok: true};
}

async function restartTgws() {
  if(tgwsStartPromise) {
    try {
      await tgwsStartPromise;
    } catch(e) {}
  }
  tgwsStopRequested = true;
  await stopTgws();
  tgwsStopRequested = false;
  return startTgws(loadConfig(), {force: true});
}

/* --------------------------------------------------------------------------
 * Мост WebSocket -> MTProto
 * ------------------------------------------------------------------------ */

async function stopBridge() {
  const current = bridge;
  bridge = null;
  bridgePort = 0;
  if(current) {
    try {
      await current.close();
    } catch(e) {}
  }
}

async function startBridge() {
  await stopBridge();

  const config = loadConfig();
  if(!config.enabled) {
    return;
  }

  const target = effectiveTarget(config);
  const secret = normalizeSecret(target.secret);
  if(!secret) {
    log('секрет активного прокси не задан — мост не запущен');
    return;
  }

  const first = Math.max(1024, Math.min(65535, Number(config.wsPort) || 14444));
  for(let attempt = 0; attempt < 10; ++attempt) {
    const port = first + attempt;
    if(port > 65535) {
      break;
    }
    try {
      bridge = await createBridge({
        listenPort: port,
        targetHost: target.host,
        targetPort: target.port,
        secret: target.secret,
        gateToken: config.mode === 'tgws' ? config.gateToken : '',
        onLog: (message) => log('[bridge] ' + message)
      });
      bridgePort = bridge.port;
      log('[bridge] слушает ws://127.0.0.1:' + bridgePort + ' → ' + target.host + ':' + target.port +
        ' (' + (config.mode === 'tgws' ? 'Дональд Фикс' : 'мой MTProto') + ')');
      return;
    } catch(error) {
      if(error.code !== 'EADDRINUSE') {
        log('[bridge] не удалось поднять мост: ' + error.message);
        return;
      }
    }
  }
}

/** Вызывается из main.js до создания окна. */
async function prepare() {
  const config = loadConfig();

  // * Мост поднимаем сразу: он не ждёт TgWsProxy и нужен для подмены worker-а.
  await startBridge();

  // * TgWsProxy и gatekeeper стартуют в фоне, чтобы не задерживать окно.
  if(config.tgws.enabled && config.tgws.autoStart !== false) {
    startTgws(config)
      .then((started) => {
        if(!started.ok) {
          tgwsLastError = started.error;
          log('[tgws] автозапуск не удался: ' + started.error);
        }
        return started;
      })
      .catch((error) => {
        tgwsLastError = error.message;
        log('[tgws] автозапуск: ' + error.message);
      });
  } else {
    await stopGate();
  }

  const updated = loadConfig();
  const target = effectiveTarget(updated);
  const secret = normalizeSecret(target.secret);
  const signature = updated.enabled && bridgePort && secret
    ? (bridgePort + ':' + secret + ':' + updated.mode + ':' + target.host + ':' + target.port)
    : 'off';

  // * worker-файлы отдаются с Cache-Control: immutable, поэтому при смене
  // * режима прокси старый (непатченный) JS мог бы остаться в HTTP-кэше.
  if(updated.servedSignature !== signature) {
    updated.servedSignature = signature;
    saveConfig(updated);
    session.defaultSession.clearCache()
      .then(() => log('HTTP-кэш очищен (режим прокси изменился)'))
      .catch(() => {});
  }
}

/* --------------------------------------------------------------------------
 * Патч worker-а и HTTP
 * ------------------------------------------------------------------------ */

function currentPatch() {
  const config = loadConfig();
  if(!config.enabled || !bridgePort) {
    return null;
  }
  const target = effectiveTarget(config);
  const secret = normalizeSecret(target.secret);
  if(!secret) {
    return null;
  }

  return {
    secret,
    url: 'ws://127.0.0.1:' + bridgePort,
    port: bridgePort,
    mode: config.mode,
    target
  };
}

function patchWorker(text) {
  const patch = currentPatch();
  if(!patch || !text.includes(WORKER_STUB)) {
    return null;
  }

  const replacement =
    'function Fe(){return ' + JSON.stringify(patch.secret) + '}' +
    'function Ie(e,t,n){return ' + JSON.stringify(patch.url) + '}';

  return text.replace(WORKER_STUB, replacement);
}

/**
 * Подмена URL worker-а в index.html.
 *
 * Worker-скрипты кэшируются Chromium (в т.ч. service worker-ом), поэтому
 * одного Cache-Control недостаточно: адрес файла не меняется между сборками.
 * Добавляем к адресу свой параметр — при смене прокси это гарантированно
 * новый URL, и клиент обязан прийти на наш сервер за пропатченным файлом.
 */
function injectHtml(html) {
  const patch = currentPatch();
  if(!patch) {
    return html;
  }

  const tag = 'p' + patch.port + patch.secret.slice(0, 8) + (patch.mode === 'tgws' ? 't' : 'e');

  const script =
    '<script>(function(){' +
    'var TAG=' + JSON.stringify(tag) + ';' +
    'function fix(value){' +
      'try{' +
        'var url=new URL(String(value),location.href);' +
        'if(/\\/index\\.worker-[^/]+\\.js$/.test(url.pathname)){' +
          'url.searchParams.set("dgproxy",TAG);' +
          'return url.href;' +
        '}' +
      '}catch(e){}' +
      'return value;' +
    '}' +
    '["Worker","SharedWorker"].forEach(function(name){' +
      'var Original=window[name];' +
      'if(!Original)return;' +
      'window[name]=new Proxy(Original,{construct:function(target,args,newTarget){' +
        'if(args.length){' +
          'var first=args[0];' +
          'if(typeof first==="string"){args[0]=fix(first);}' +
          'else if(first&&typeof first.href==="string"){try{args[0]=new URL(fix(first.href));}catch(e){}}' +
        '}' +
        'return Reflect.construct(target,args,newTarget);' +
      '}});' +
    '});' +
    '})();</script>';

  return html.replace('</head>', script + '</head>');
}

function servePatchedWorker(urlPath, res) {
  if(!/^\/index\.worker-[A-Za-z0-9_-]+\.js$/.test(urlPath)) {
    return false;
  }

  const patch = currentPatch();
  if(!patch) {
    return false;
  }

  const file = path.join(DIST_DIR, urlPath.slice(1));
  let patched = null;
  try {
    if(!fs.existsSync(file)) {
      return false;
    }
    patched = patchWorker(fs.readFileSync(file, 'utf8'));
  } catch(e) {
    log('не удалось пропатчить worker: ' + e.message);
    return false;
  }

  if(!patched) {
    return false;
  }

  res.writeHead(200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    // * не кэшируем: адрес файла не меняется, а содержимое зависит от настроек
    'Cache-Control': 'no-store, no-cache, must-revalidate'
  });
  res.end(patched);
  log('worker отправлен с прокси ' + patch.url);
  return true;
}

function sendJson(res, data) {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve) => {
    let text = '';
    req.on('data', (chunk) => {
      text += chunk;
      if(text.length > 1024 * 1024) {
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(text || '{}'));
      } catch(e) {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function tcpReachable(host, port, timeout) {
  return new Promise((resolve) => {
    const socket = net.connect({host, port});
    let done = false;
    const finish = (value) => {
      if(done) {
        return;
      }
      done = true;
      try { socket.destroy(); } catch(e) {}
      resolve(value);
    };
    socket.setTimeout(timeout || 700);
    socket.on('connect', () => finish(true));
    socket.on('timeout', () => finish(false));
    socket.on('error', () => finish(false));
  });
}

async function status() {
  const config = loadConfig();
  const target = effectiveTarget(config);
  const tgws = await tgwsStatus();
  const reachable = config.mode === 'tgws'
    ? !!tgws.internalRunning
    : await tcpReachable(target.host, target.port, 700);
  return {
    enabled: !!config.enabled,
    mode: config.mode,
    host: target.host,
    port: target.port,
    secret: target.secret,
    wsPort: config.wsPort,
    bridgePort,
    running: !!bridge,
    targetReachable: reachable,
    external: config.external,
    tgws,
    appVersion: app.getVersion(),
    events: events.slice(-40)
  };
}

/* --------------------------------------------------------------------------
 * Сохранение настроек
 * ------------------------------------------------------------------------ */

function mergeTarget(target, body) {
  if(!body || typeof body !== 'object') {
    return target;
  }
  if(body.host !== undefined) target.host = String(body.host || '').trim() || '127.0.0.1';
  if(body.port !== undefined) target.port = Number(body.port) || target.port;
  if(body.secret !== undefined) target.secret = String(body.secret || '').trim();
  return target;
}

function mergeTgws(target, body) {
  if(!body || typeof body !== 'object') {
    return target;
  }
  const allowed = [
    'enabled', 'autoStart', 'host', 'port', 'secret', 'verbose', 'log_max_mb',
    'buf_kb', 'pool_size', 'cfproxy', 'h2', 'cfproxy_user_domain_enabled',
    'cfproxy_worker_enabled', 'force_test_dc', 'no_secure', 'fake_tls_domain',
    'proxy_protocol'
  ];
  for(const key of allowed) {
    if(body[key] !== undefined) {
      target[key] = body[key];
    }
  }
  if(body.dc_ip !== undefined) target.dc_ip = normalizeDcList(body.dc_ip);
  if(body.cfproxy_user_domain !== undefined) target.cfproxy_user_domain = coerceList(body.cfproxy_user_domain);
  if(body.cfproxy_worker_domain !== undefined) target.cfproxy_worker_domain = coerceList(body.cfproxy_worker_domain);
  target.host = String(target.host || '127.0.0.1').trim() || '127.0.0.1';
  target.port = Number(target.port) || Number(DEFAULT_TGWS.port);
  target.secret = String(target.secret || '').trim();
  target.enabled = !!target.enabled;
  target.autoStart = !!target.autoStart;
  return target;
}

function validateTgws(config) {
  if(!isSecret(config.tgws.secret)) {
    return 'секрет «Дональд Фикс»: нужно 32 hex-символа';
  }
  if(!config.tgws.port || config.tgws.port < 1 || config.tgws.port > 65535) {
    return 'порт «Дональд Фикс» должен быть от 1 до 65535';
  }
  for(const entry of config.tgws.dc_ip) {
    if(!/^\d{1,3}:(\d{1,3}\.){3}\d{1,3}$/.test(entry)) {
      return 'DC IP: неверный формат «' + entry + '», нужно DC:IP';
    }
  }
  return '';
}

async function applySave(body) {
  const config = loadConfig();
  const payload = body && body.config && typeof body.config === 'object' ? body.config : (body || {});

  if(payload.mode === 'external' || payload.mode === 'tgws') {
    config.mode = payload.mode;
  }
  if(payload.enabled !== undefined) {
    config.enabled = !!payload.enabled;
  }
  if(payload.wsPort !== undefined) {
    config.wsPort = Number(payload.wsPort) || Number(DEFAULTS.wsPort);
  }
  if(payload.autoOpen !== undefined) {
    config.autoOpen = !!payload.autoOpen;
  }

  if(payload.external && typeof payload.external === 'object') {
    mergeTarget(config.external, payload.external);
  }
  if(payload.tgws && typeof payload.tgws === 'object') {
    mergeTgws(config.tgws, payload.tgws);
  }

  // * совместимость со старым API: host/port/secret на верхнем уровне.
  if(payload.host !== undefined || payload.port !== undefined || payload.secret !== undefined) {
    const target = config.mode === 'external' ? config.external : config.tgws;
    mergeTarget(target, payload);
  }

  if(config.enabled && config.mode === 'external' && !isSecret(config.external.secret)) {
    throw new Error('для старого способа нужен секрет: 32 hex или ссылка tg://proxy');
  }
  const tgwsError = validateTgws(config);
  if(tgwsError) {
    throw new Error(tgwsError);
  }

  if(!saveConfig(config)) {
    throw new Error('не удалось записать конфиг');
  }
  writeTgwsConfig(config);

  let tgwsRestarted = false;
  if(config.tgws.enabled) {
    if(config.tgws.autoStart !== false) {
      const wasRunning = (await tgwsStatus()).running;
      if(wasRunning && tgwsProcess && tgwsProcess.exitCode === null) {
        // * настройки могли измениться — перезапускаем управляемый процесс
        await restartTgws();
        tgwsRestarted = true;
      } else if(!wasRunning) {
        const started = await startTgws(loadConfig());
        tgwsRestarted = !!started.ok;
        if(!started.ok) {
          tgwsLastError = started.error;
        }
      }
    }
  } else {
    await stopTgws();
  }

  await startBridge();

  const updated = loadConfig();
  const target = effectiveTarget(updated);
  const secret = normalizeSecret(target.secret);
  const signature = updated.enabled && bridgePort && secret
    ? (bridgePort + ':' + secret + ':' + updated.mode + ':' + target.host + ':' + target.port)
    : 'off';
  if(updated.servedSignature !== signature) {
    try { await session.defaultSession.clearCache(); } catch(e) {}
    updated.servedSignature = signature;
    saveConfig(updated);
  }

  return {
    ok: true,
    tgwsRestarted,
    requiresRelaunch: true,
    status: await status()
  };
}

/* --------------------------------------------------------------------------
 * Окно
 * ------------------------------------------------------------------------ */

function setBaseUrl(url) {
  baseUrl = String(url || '');
}

function openWindow(tab) {
  if(!baseUrl) {
    return;
  }

  const suffix = tab ? '#' + tab : '';
  if(proxyWindow && !proxyWindow.isDestroyed()) {
    proxyWindow.show();
    proxyWindow.focus();
    if(tab) {
      proxyWindow.webContents.executeJavaScript(
        'window.__setProxyTab && window.__setProxyTab(' + JSON.stringify(tab) + ')'
      ).catch(() => {});
    }
    return;
  }

  proxyWindow = new BrowserWindow({
    width: 720,
    height: 900,
    minWidth: 560,
    minHeight: 620,
    title: 'Duckgram — проксирование',
    backgroundColor: '#17212b',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  proxyWindow.removeMenu();
  proxyWindow.loadURL(baseUrl + '/duckgram-proxy' + suffix);
  proxyWindow.on('closed', () => {
    proxyWindow = null;
  });
  proxyWindow.once('ready-to-show', () => proxyWindow.show());
}

function autoOpenIfNeeded() {
  const config = loadConfig();
  if(config.autoOpen === false || config.enabled) {
    return;
  }
  setTimeout(openWindow, 6500);
}

/* --------------------------------------------------------------------------
 * API страницы
 * ------------------------------------------------------------------------ */

function queue(task) {
  const next = busy.then(task, task);
  busy = next.catch(() => {});
  return next;
}

async function testTarget(body) {
  const config = loadConfig();
  const which = body.target === 'external' ? 'external' : 'tgws';
  const savedTarget = which === 'external' ? config.external : config.tgws;
  const host = String(body.host || savedTarget.host || '127.0.0.1').trim();
  const port = Number(body.port) || Number(savedTarget.port) || 1443;
  const secret = normalizeSecret(body.secret || savedTarget.secret);

  if(!secret) {
    return {
      target: which,
      tcp: {ok: false, stage: 'secret', error: 'секрет не задан или неверный', ms: 0},
      ws: {ok: false, stage: 'secret', error: 'секрет не задан или неверный', ms: 0}
    };
  }

  const tcp = await probeTcp({
    host,
    port,
    secret,
    gateToken: which === 'tgws' ? config.gateToken : '',
    dcId: 2,
    timeout: 8000
  });
  const active = effectiveTarget(config);
  const activeSecret = normalizeSecret(active.secret);
  const bridgeMatches = config.mode === which && bridgePort && activeSecret &&
    active.host === host && Number(active.port) === Number(port);
  const ws = bridgeMatches
    ? await probeWs({wsPort: bridgePort, secret: activeSecret, dcId: 2, timeout: 8000})
    : {
        ok: false,
        stage: 'bridge',
        error: 'мост сейчас направлен на другой способ — сохраните настройки и перезапустите Duckgram',
        ms: 0
      };

  return {target: which, tcp, ws};
}

async function handleApi(pathname, req, res) {
  const action = pathname.slice('/api/proxy/'.length);
  const body = req.method === 'POST' ? await readJson(req) : {};

  if(action === 'status') {
    return sendJson(res, await status());
  }

  if(action === 'config') {
    return sendJson(res, {config: loadConfig(), defaults: DEFAULTS});
  }

  if(action === 'import') {
    const config = readLegacyTgwsConfig();
    if(!config) {
      return sendJson(res, {ok: false, error: 'конфиг старого TgWsProxy не найден'});
    }
    return sendJson(res, {
      ok: true,
      host: config.host || '127.0.0.1',
      port: Number(config.port) || 1080,
      secret: config.secret || '',
      dc_ip: config.dc_ip || DEFAULT_DC_IP,
      cfproxy: config.cfproxy !== false,
      h2: config.h2 !== false,
      pool_size: config.pool_size,
      buf_kb: config.buf_kb,
      fake_tls_domain: config.fake_tls_domain || '',
      running: await tcpReachable(config.host || '127.0.0.1', Number(config.port) || 1080, 600)
    });
  }

  if(action === 'save') {
    return sendJson(res, await queue(() => applySave(body)));
  }

  if(action === 'test') {
    return sendJson(res, await testTarget(body));
  }

  if(action === 'tgwsSecret') {
    return sendJson(res, {ok: true, secret: makeSecret()});
  }

  if(action === 'tgwsLogs') {
    return sendJson(res, {ok: true, lines: tgwsLogTail(64 * 1024), path: tgwsLogPath()});
  }

  if(action === 'tgwsOpenLog') {
    const file = tgwsLogPath();
    if(!fs.existsSync(file)) {
      return sendJson(res, {ok: false, error: 'лог «Дональд Фикс» ещё не создан'});
    }
    const error = await shell.openPath(file);
    return sendJson(res, error ? {ok: false, error} : {ok: true, path: file});
  }

  if(action === 'tgwsStart') {
    if(body.tgws) {
      const config = loadConfig();
      mergeTgws(config.tgws, body.tgws);
      config.tgws.enabled = true;
      if(!saveConfig(config)) {
        return sendJson(res, {ok: false, error: 'не удалось сохранить конфиг'});
      }
    }
    const result = await queue(() => startTgws(loadConfig(), {force: true}));
    if(!result.ok) {
      tgwsLastError = result.error;
    }
    return sendJson(res, Object.assign({}, result, {status: await status()}));
  }

  if(action === 'tgwsStop') {
    const result = await queue(() => stopTgws());
    return sendJson(res, Object.assign({}, result, {status: await status()}));
  }

  if(action === 'tgwsRestart') {
    const result = await queue(() => restartTgws());
    if(!result.ok) {
      tgwsLastError = result.error;
    }
    return sendJson(res, Object.assign({}, result, {status: await status()}));
  }

  // * старые кнопки страницы
  if(action === 'start') {
    const result = await queue(() => startTgws(loadConfig(), {force: true}));
    return sendJson(res, Object.assign({}, result, {status: await status()}));
  }

  if(action === 'disable') {
    const config = loadConfig();
    config.enabled = false;
    saveConfig(config);
    await queue(stopBridge);
    return sendJson(res, Object.assign({ok: true}, await status()));
  }

  if(action === 'enable') {
    const config = loadConfig();
    config.enabled = true;
    saveConfig(config);
    await queue(startBridge);
    return sendJson(res, Object.assign({ok: true}, await status()));
  }

  if(action === 'relaunch') {
    sendJson(res, {ok: true});
    setTimeout(() => {
      app.relaunch();
      app.exit(0);
    }, 250);
    return;
  }

  res.writeHead(404, {'Content-Type': 'application/json; charset=utf-8'});
  res.end('{"ok":false,"error":"unknown action"}');
}

/** Возвращает true, если запрос обслужен этим модулем. */
function handleRequest(req, res, urlPath) {
  if(urlPath === '/duckgram-proxy' || urlPath === '/duckgram-proxy/') {
    try {
      const html = fs.readFileSync(PAGE_FILE);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(html);
    } catch(error) {
      res.writeHead(500);
      res.end('proxy page is missing');
    }
    return true;
  }

  if(urlPath.startsWith('/api/proxy/')) {
    handleApi(urlPath, req, res).catch((error) => {
      log('API error: ' + error.message);
      try {
        sendJson(res, {ok: false, error: error.message});
      } catch(e) {}
    });
    return true;
  }

  return servePatchedWorker(urlPath, res);
}

/* --------------------------------------------------------------------------
 * Меню / завершение
 * ------------------------------------------------------------------------ */

function startTgwsFromMenu() {
  startTgws(loadConfig(), {force: true})
    .then((result) => {
      if(!result.ok) {
        tgwsLastError = result.error;
        log('[tgws] запуск из меню: ' + result.error);
      }
    })
    .catch((error) => log('[tgws] запуск из меню: ' + error.message));
}

function stopTgwsFromMenu() {
  stopTgws().catch((error) => log('[tgws] остановка из меню: ' + error.message));
}

function restartTgwsFromMenu() {
  restartTgws().catch((error) => log('[tgws] перезапуск из меню: ' + error.message));
}

/** Вызывается из main.js при выходе. */
function shutdown() {
  appQuitting = true;
  tgwsStopRequested = true;
  stopGate().catch(() => {});
  flushLogSync();
  if(tgwsRestartTimer) {
    clearTimeout(tgwsRestartTimer);
    tgwsRestartTimer = null;
  }
  const child = tgwsProcess;
  tgwsProcess = null;
  if(child) {
    try { child.kill(); } catch(e) {}
    if(child.pid) {
      try {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/f', '/t'], {
          windowsHide: true,
          stdio: 'ignore'
        });
        killer.on('error', () => {});
      } catch(e) {}
    }
  }
}

module.exports = {
  prepare,
  setBaseUrl,
  openWindow,
  autoOpenIfNeeded,
  handleRequest,
  injectHtml,
  loadConfig,
  saveConfig,
  status,
  patchWorker,
  currentPatch,
  startTgwsFromMenu,
  stopTgwsFromMenu,
  restartTgwsFromMenu,
  shutdown
};
