'use strict';

/**
 * Локальный мост WebSocket -> MTProto (TCP).
 *
 * Duckgram умеет говорить только WebSocket (см. index.worker-*.js, класс
 * `Pe`/`Ge`): внутри WS-фреймов он несёт обычный obfuscated-MTProto.
 * TgWsProxy слушает обычный TCP. Этот модуль принимает WS-соединение от
 * клиента, снимает WS-фрейминг и передаёт байты в TCP-прокси, а обратный
 * поток снова разбивает на WS-сообщения (по одному MTProto-пакету на
 * сообщение — клиент читает ровно один пакет на сообщение).
 *
 * Никаких внешних зависимостей: только http/net/crypto из Node.
 */

const http = require('http');
const net = require('net');
const crypto = require('crypto');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 32 * 1024 * 1024;

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest();
}

/** Приводит секрет к 16 байтам. Понимает hex, `dd`/`ee` префикс и tg:// ссылку. */
function secretBytes(value) {
  let text = String(value || '').trim();
  if(!text) {
    return null;
  }

  try {
    if(text.startsWith('tg://')) {
      text = new URL(text).searchParams.get('secret') || '';
    }
  } catch(e) {}

  text = text.replace(/\s+/g, '').toLowerCase();
  if(!/^[0-9a-f]+$/.test(text) || text.length < 32) {
    return null;
  }

  // `dd`/`ee`/`cc` — режимы MTProxy; для обфускации нужны только 16 байт.
  if(text.length >= 34 && /^(dd|ee|cc)/.test(text)) {
    text = text.slice(2, 34);
  }

  text = text.slice(0, 32);
  return Buffer.from(text, 'hex');
}

/** Нормализованный 32-символьный hex без префикса (то, что ждёт tweb). */
function normalizeSecret(value) {
  const bytes = secretBytes(value);
  return bytes && bytes.length === 16 ? bytes.toString('hex') : '';
}

function buildInit(secret, dcId) {
  const init = crypto.randomBytes(64);
  init[0] = 0x04;
  init[4] = 0x11;

  const encryptor = crypto.createCipheriv(
    'aes-256-ctr',
    sha256(Buffer.concat([init.subarray(8, 40), secret])),
    init.subarray(40, 56)
  );
  const keystream = encryptor.update(Buffer.alloc(64));

  const tail = Buffer.alloc(8);
  tail[0] = tail[1] = tail[2] = tail[3] = 0xef;
  tail.writeInt16LE(dcId, 4);
  tail[6] = crypto.randomBytes(1)[0];
  tail[7] = crypto.randomBytes(1)[0];

  for(let i = 0; i < 8; ++i) {
    init[56 + i] = tail[i] ^ keystream[56 + i];
  }

  return init;
}

function buildCiphers(init, secret) {
  const encKey = sha256(Buffer.concat([init.subarray(8, 40), secret]));
  const encIv = init.subarray(40, 56);

  const reversed = Buffer.from(init.subarray(8, 56)).reverse();
  const decKey = sha256(Buffer.concat([reversed.subarray(0, 32), secret]));
  const decIv = reversed.subarray(32, 48);

  const enc = crypto.createCipheriv('aes-256-ctr', encKey, encIv);
  // * init уже «потратил» первые 64 байта ключевого потока
  enc.update(Buffer.alloc(64));

  return {
    enc,
    dec: crypto.createDecipheriv('aes-256-ctr', decKey, decIv),
    // отдельный дешифратор только чтобы прочитать тег протокола в init
    peek: crypto.createDecipheriv('aes-256-ctr', encKey, encIv)
  };
}

function buildReqPq(encryptor) {
  const nonce = crypto.randomBytes(16);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const random = BigInt(crypto.randomBytes(4).readUInt32LE(0) & 0x3fffffff);

  const msgId = (now << 32n) | (random << 2n);
  const body = Buffer.alloc(20);
  body.writeUInt32LE(0xbe7e8ef1, 0); // req_pq_multi
  nonce.copy(body, 4);

  const payload = Buffer.alloc(40);
  payload.writeBigUInt64LE(0n, 0); // auth_key_id
  payload.writeBigUInt64LE(msgId, 8);
  payload.writeUInt32LE(body.length, 16);
  body.copy(payload, 20);

  const frame = Buffer.alloc(1 + payload.length);
  frame[0] = payload.length >> 2; // abridged: длина в 4-байтовых словах
  payload.copy(frame, 1);

  return {
    frame: encryptor.update(frame),
    nonce
  };
}

/** Разбирает один abridged-пакет из расшифрованного потока. */
function readAbridged(plain) {
  if(plain.length < 1) {
    return 0;
  }
  const first = plain[0];
  if(first < 0x7f) {
    return 1 + first * 4;
  }
  if(plain.length < 4) {
    return 0;
  }
  return 4 + (plain[1] | (plain[2] << 8) | (plain[3] << 16)) * 4;
}

function readIntermediate(plain) {
  if(plain.length < 4) {
    return 0;
  }
  return 4 + plain.readUInt32LE(0);
}

function findResPQ(payload, nonce) {
  if(payload.length < 24) {
    return false;
  }
  // * payload — целый транспортный пакет: 1 байт (abridged) или 4 байта
  // * (intermediate) заголовка, затем auth_key_id(8) + msg_id(8) + len(4).
  const header = payload[0] < 0x7f ? 1 : 4;
  const body = payload.subarray(header + 20);
  if(body.length < 20 || body.readUInt32LE(0) !== 0x05162463) {
    return false;
  }
  return nonce ? body.subarray(4, 20).equals(nonce) : true;
}

/* --------------------------------------------------------------------------
 * WebSocket helpers
 * ------------------------------------------------------------------------ */

function wsAccept(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

function wsFrame(opcode, payload) {
  const length = payload.length;
  let header;

  if(length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if(length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(length, 6);
  }

  return Buffer.concat([header, payload]);
}

function wsMaskedFrame(opcode, payload) {
  const mask = crypto.randomBytes(4);
  const masked = Buffer.from(payload);
  for(let i = 0; i < masked.length; ++i) {
    masked[i] ^= mask[i & 3];
  }

  const length = masked.length;
  let header;

  if(length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | length]);
  } else if(length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(length, 6);
  }

  return Buffer.concat([header, mask, masked]);
}

/** Разбор входящих (маскированных) кадров клиента. */
function createFrameParser(onFrame) {
  let buffer = Buffer.alloc(0);

  return function push(chunk) {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;

    for(;;) {
      if(buffer.length < 2) {
        return;
      }

      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let length = buffer[1] & 0x7f;
      let offset = 2;

      if(length === 126) {
        if(buffer.length < 4) {
          return;
        }
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if(length === 127) {
        if(buffer.length < 10) {
          return;
        }
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }

      if(length > MAX_FRAME) {
        throw new Error('frame too large');
      }

      let mask = null;
      if(masked) {
        if(buffer.length < offset + 4) {
          return;
        }
        mask = buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      if(buffer.length < offset + length) {
        return;
      }

      let payload = buffer.subarray(offset, offset + length);
      if(masked) {
        payload = Buffer.from(payload);
        for(let i = 0; i < payload.length; ++i) {
          payload[i] ^= mask[i & 3];
        }
      }

      buffer = buffer.subarray(offset + length);
      onFrame(opcode, payload);
    }
  };
}

/* --------------------------------------------------------------------------
 * Мост
 * ------------------------------------------------------------------------ */

function createBridge(options) {
  const targetHost = options.targetHost || '127.0.0.1';
  const targetPort = Number(options.targetPort) || 1443;
  const secret = secretBytes(options.secret);
  const gateToken = /^[0-9a-f]{32}$/i.test(String(options.gateToken || ''))
    ? Buffer.from(String(options.gateToken), 'hex')
    : null;
  const log = options.onLog || function() {};
  const debug = options.debug === true;
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    res.writeHead(426, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end('WebSocket only');
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));

    const key = req.headers['sec-websocket-key'];
    if(!key) {
      socket.destroy();
      return;
    }

    socket.setNoDelay(true);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + wsAccept(key) + '\r\n' +
      'Sec-WebSocket-Protocol: binary\r\n' +
      '\r\n'
    );

    const tcp = net.connect({host: targetHost, port: targetPort});
    tcp.setNoDelay(true);

    let closed = false;
    let tcpReady = false;
    let pending = [];
    let initSeen = false;
    let inspect = null;
    let readPacket = readAbridged;
    let cipherBuffer = Buffer.alloc(0);
    let plainBuffer = Buffer.alloc(0);
    let debugFrames = 0;

    const closeAll = (notify) => {
      if(closed) {
        return;
      }
      closed = true;
      if(notify) {
        try {
          socket.write(wsFrame(0x8, Buffer.from([0x03, 0xe8])));
        } catch(e) {}
      }
      try { tcp.destroy(); } catch(e) {}
      try { socket.destroy(); } catch(e) {}
    };

    const send = (opcode, payload) => {
      if(closed || socket.destroyed) {
        return;
      }
      try {
        socket.write(wsFrame(opcode, payload));
      } catch(e) {
        closeAll(false);
      }
    };

    const setupInspection = (init) => {
      if(!secret || init.length < 64) {
        return;
      }

      try {
        const encKey = sha256(Buffer.concat([init.subarray(8, 40), secret]));
        const peek = crypto.createDecipheriv('aes-256-ctr', encKey, init.subarray(40, 56));
        const head = Buffer.concat([peek.update(init), peek.final()]);
        const tag = head[56];

        // * ответы Telegram идут уже другим ключом — им и расшифровываем поток
        const reversed = Buffer.from(init.subarray(8, 56)).reverse();
        const decKey = sha256(Buffer.concat([reversed.subarray(0, 32), secret]));
        const decIv = reversed.subarray(32, 48);

        readPacket = tag === 0xee ? readIntermediate : readAbridged;
        inspect = crypto.createDecipheriv('aes-256-ctr', decKey, decIv);
        if(debug) {
          log('протокол: ' + (tag === 0xee ? 'intermediate' : 'abridged'));
        }
      } catch(e) {
        log('не удалось определить протокол: ' + e.message);
      }
    };

    const drain = () => {
      for(;;) {
        const size = readPacket(plainBuffer);
        if(!size || size > MAX_FRAME || size > cipherBuffer.length) {
          return;
        }

        const chunk = cipherBuffer.subarray(0, size);
        cipherBuffer = cipherBuffer.subarray(size);
        plainBuffer = plainBuffer.subarray(size);
        send(0x2, chunk);
      }
    };

    tcp.on('connect', () => {
      tcpReady = true;
      // * Префикс gatekeeper: говорит, что подключился именно Duckgram.
      if(gateToken) {
        tcp.write(gateToken);
      }
      for(const chunk of pending) {
        tcp.write(chunk);
      }
      pending = [];
    });

    tcp.on('data', (chunk) => {
      if(debug && debugFrames <= 12) {
        log('<- tcp ' + chunk.length + ' Б');
      }
      cipherBuffer = Buffer.concat([cipherBuffer, chunk]);
      let plain = chunk;
      if(inspect) {
        try {
          plain = inspect.update(chunk);
        } catch(e) {
          plain = Buffer.alloc(0);
        }
      }
      plainBuffer = Buffer.concat([plainBuffer, plain]);
      drain();
    });

    tcp.on('error', (error) => {
      log('ошибка TCP ' + targetHost + ':' + targetPort + ' — ' + error.code);
      closeAll(true);
    });

    tcp.on('close', () => closeAll(true));

    const forward = (payload) => {
      if(!initSeen && payload.length >= 64) {
        initSeen = true;
        setupInspection(payload);
      }
      if(debug && ++debugFrames <= 6) {
        log('-> tcp кадр ' + payload.length + ' Б');
      }
      if(tcpReady) {
        tcp.write(payload);
      } else {
        pending.push(payload);
      }
    };

    const parse = createFrameParser((opcode, payload) => {
      if(opcode === 0x2 || opcode === 0x1) {
        forward(payload);
      } else if(opcode === 0x8) {
        closeAll(false);
      } else if(opcode === 0x9) {
        send(0xA, payload);
      }
    });

    socket.on('data', (chunk) => {
      try {
        parse(chunk);
      } catch(e) {
        log('ошибка кадра: ' + e.message);
        closeAll(true);
      }
    });

    socket.on('error', () => closeAll(false));
    socket.on('close', () => closeAll(false));
  });

  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };

    const onListening = () => {
      server.removeListener('error', onError);
      server.on('error', (error) => log('сервер: ' + error.message));
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => {
          // * Duckgram держит WS-соединения открытыми; server.close() ждёт их
          // * завершения, поэтому закрываем принудительно, иначе «Выключить»
          // * и перезапуск зависают.
          for(const socket of sockets) {
            try { socket.destroy(); } catch(e) {}
          }
          sockets.clear();

          let settled = false;
          const finish = () => {
            if(settled) {
              return;
            }
            settled = true;
            done();
          };

          try {
            if(typeof server.closeAllConnections === 'function') {
              server.closeAllConnections();
            }
            server.close(finish);
          } catch(e) {
            finish();
          }

          setTimeout(finish, 1500);
        })
      });
    };

    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(Number(options.listenPort) || 14444, '127.0.0.1');
  });
}

/* --------------------------------------------------------------------------
 * Проверки
 * ------------------------------------------------------------------------ */

/** Прямая проверка TCP-прокси настоящим MTProto-запросом req_pq_multi. */
function probeTcp(options) {
  const host = options.host || '127.0.0.1';
  const port = Number(options.port) || 1443;
  const secret = secretBytes(options.secret);
  const gateToken = /^[0-9a-f]{32}$/i.test(String(options.gateToken || ''))
    ? Buffer.from(String(options.gateToken), 'hex')
    : null;
  const timeout = Number(options.timeout) || 8000;
  const started = Date.now();

  return new Promise((resolve) => {
    if(!secret) {
      return resolve({ok: false, stage: 'secret', error: 'секрет не задан или неверный', ms: 0});
    }

    const init = buildInit(secret, Number(options.dcId) || 2);
    const ciphers = buildCiphers(init, secret);
    const request = buildReqPq(ciphers.enc);

    let stage = 'connect';
    let buffer = Buffer.alloc(0);
    let finished = false;
    let answered = false;

    const socket = net.connect({host, port});
    socket.setNoDelay(true);

    const finish = (result) => {
      if(finished) {
        return;
      }
      finished = true;
      try { socket.destroy(); } catch(e) {}
      resolve(Object.assign({ms: Date.now() - started, stage, answered}, result));
    };

    const timer = setTimeout(() => {
      finish({ok: false, error: answered ? 'ответ получен, но не resPQ' : 'нет ответа от Telegram'});
    }, timeout);

    socket.on('connect', () => {
      stage = 'handshake';
      socket.write(Buffer.concat([gateToken || Buffer.alloc(0), init, request.frame]));
    });

    socket.on('data', (chunk) => {
      let plain;
      try {
        plain = ciphers.dec.update(chunk);
      } catch(e) {
        return;
      }

      buffer = Buffer.concat([buffer, plain]);

      for(;;) {
        const size = readAbridged(buffer);
        if(!size || size > buffer.length) {
          return;
        }

        const packet = buffer.subarray(0, size);
        buffer = buffer.subarray(size);

        if(findResPQ(packet, request.nonce)) {
          answered = true;
          clearTimeout(timer);
          finish({ok: true, stage: 'telegram'});
          return;
        }
      }
    });

    socket.on('error', (error) => {
      clearTimeout(timer);
      finish({ok: false, error: 'соединение отклонено: ' + error.code});
    });

    socket.on('close', () => {
      clearTimeout(timer);
      finish({ok: false, error: 'прокси закрыл соединение (неверный секрет или нет upstream)'});
    });
  });
}

/**
 * Та же проверка, но через наш WS-мост — ровно тем путём, которым пойдёт
 * Duckgram. Позволяет отличить «мост сломан» от «Telegram недоступен».
 */
function probeWs(options) {
  const host = '127.0.0.1';
  const port = Number(options.wsPort);
  const secret = secretBytes(options.secret);
  const timeout = Number(options.timeout) || 8000;
  const started = Date.now();

  return new Promise((resolve) => {
    if(!secret) {
      return resolve({ok: false, stage: 'secret', error: 'секрет не задан или неверный', ms: 0});
    }

    const init = buildInit(secret, Number(options.dcId) || 2);
    const ciphers = buildCiphers(init, secret);
    const request = buildReqPq(ciphers.enc);
    const key = crypto.randomBytes(16).toString('base64');

    let stage = 'connect';
    let finished = false;
    let upgraded = false;
    let buffer = Buffer.alloc(0);
    let httpBuffer = Buffer.alloc(0);

    const socket = net.connect({host, port});
    socket.setNoDelay(true);

    const finish = (result) => {
      if(finished) {
        return;
      }
      finished = true;
      try { socket.destroy(); } catch(e) {}
      resolve(Object.assign({ms: Date.now() - started, stage}, result));
    };

    const timer = setTimeout(() => {
      finish({ok: false, error: upgraded ? 'мост работает, Telegram не ответил' : 'мост не ответил'});
    }, timeout);

    const parseFrames = () => {
      for(;;) {
        if(buffer.length < 2) {
          return;
        }
        const opcode = buffer[0] & 0x0f;
        let length = buffer[1] & 0x7f;
        let offset = 2;
        if(length === 126) {
          if(buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if(length === 127) {
          if(buffer.length < 10) return;
          length = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        if(buffer.length < offset + length) {
          return;
        }

        const payload = buffer.subarray(offset, offset + length);
        buffer = buffer.subarray(offset + length);

        if(opcode === 0x8) {
          clearTimeout(timer);
          finish({ok: false, error: 'мост закрыл соединение (прокси недоступен)'});
          return;
        }
        if(opcode !== 0x2) {
          continue;
        }

        let plain;
        try {
          plain = ciphers.dec.update(payload);
        } catch(e) {
          continue;
        }

        const all = Buffer.concat([plain]);
        let pending = all;
        for(;;) {
          const size = readAbridged(pending);
          if(!size || size > pending.length) {
            break;
          }
          const packet = pending.subarray(0, size);
          pending = pending.subarray(size);
          if(findResPQ(packet, request.nonce)) {
            clearTimeout(timer);
            finish({ok: true, stage: 'telegram'});
            return;
          }
        }
      }
    };

    socket.on('connect', () => {
      socket.write(
        'GET /apiws HTTP/1.1\r\n' +
        'Host: 127.0.0.1:' + port + '\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Key: ' + key + '\r\n' +
        'Sec-WebSocket-Version: 13\r\n' +
        'Sec-WebSocket-Protocol: binary\r\n' +
        '\r\n'
      );
    });

    socket.on('data', (chunk) => {
      if(!upgraded) {
        httpBuffer = Buffer.concat([httpBuffer, chunk]);
        const end = httpBuffer.indexOf('\r\n\r\n');
        if(end === -1) {
          return;
        }
        const head = httpBuffer.subarray(0, end).toString('latin1');
        buffer = httpBuffer.subarray(end + 4);
        httpBuffer = Buffer.alloc(0);

        if(!/^HTTP\/1\.1 101/.test(head)) {
          clearTimeout(timer);
          finish({ok: false, error: 'мост отклонил подключение'});
          return;
        }

        upgraded = true;
        stage = 'bridge';
        socket.write(wsMaskedFrame(0x2, init));
        socket.write(wsMaskedFrame(0x2, request.frame));
      } else {
        buffer = Buffer.concat([buffer, chunk]);
      }

      parseFrames();
    });

    socket.on('error', (error) => {
      clearTimeout(timer);
      finish({ok: false, error: 'мост недоступен: ' + error.code});
    });

    socket.on('close', () => {
      clearTimeout(timer);
      finish({ok: false, error: upgraded ? 'мост закрыл соединение' : 'мост не отвечает'});
    });
  });
}

module.exports = {
  createBridge,
  probeTcp,
  probeWs,
  normalizeSecret,
  secretBytes,
  wsFrame,
  wsMaskedFrame
};
