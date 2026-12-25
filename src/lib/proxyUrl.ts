export type ProxyConnectionType = 'client' | 'download' | 'upload';

let _proxyUrl: string | null = null;
let _proxySecret: string | null = null;

// Dev-режим: worker-бандл Vite не получает конфиг прокси через IPC, поэтому
// синхронно забираем его у reverse-proxy из electron/main.js. В production
// ветка вырезается, и setProxyUrl/getProxyUrlForDc/getProxySecret сворачиваются.
if(import.meta.env.DEV && typeof window === 'undefined' && typeof XMLHttpRequest !== 'undefined') {
  try {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/api/proxy/dev-worker-config', false);
    xhr.send();
    if(xhr.status >= 200 && xhr.status < 300) {
      const cfg = JSON.parse(xhr.responseText);
      if(cfg && typeof cfg.url === 'string') {
        setProxyUrl(cfg.url, cfg.secret);
      }
    }
  } catch(e) {}
}

export function setProxyUrl(url: string | null, secret?: string | null) {
  _proxyUrl = url;
  _proxySecret = secret || null;
}

export function getProxyUrl(): string | null {
  return _proxyUrl;
}

export function getProxySecret(): string | null {
  return _proxySecret;
}

export function getProxyUrlForDc(_dcId: number, _connectionType?: ProxyConnectionType, _premium?: boolean): string | null {
  return _proxyUrl;
}
