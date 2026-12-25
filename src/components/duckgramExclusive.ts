import {Chat, User} from '@layer';
import getPeerActiveUsernames from '@appManagers/utils/peers/getPeerActiveUsernames';

// Эксклюзив Duckgram.
//
// Кастомные статусы-стикеры (client-side, без Premium) задаются через
// window.__DUCKGRAM_CUSTOM_STATUSES (инъекция из electron/main.js).
// Формат: {statuses: [{usernames?: string[], username?: string, userIds?: Array<string | number>, userId?: string | number, sticker: string, title?: string, enabled?: boolean}]}
export interface DuckgramCustomStatus {
  enabled?: boolean;
  sticker: string;
  title?: string;
  usernames?: string[];
  username?: string;
  userIds?: Array<string | number>;
  userId?: string | number;
}

export const DUCKGRAM_EXCLUSIVE_USERNAMES = new Set(['sIpoAVeEABx', 'VOVKAIT']);
export const DUCKGRAM_EXCLUSIVE_STICKER_URL = 'assets/img/sticker1.webp';

// Legacy-статус по списку username'ов отключён: статус задаётся только через
// duckgram-custom-status.json / window.__DUCKGRAM_CUSTOM_STATUSES.
export const DUCKGRAM_LEGACY_STATUS_ENABLED = false;

export function getDuckgramCustomStatus(peer: User | Chat | undefined, peerId?: PeerId): DuckgramCustomStatus | null {
  try {
    const raw = typeof window !== 'undefined' && window.__DUCKGRAM_CUSTOM_STATUSES;
    const statuses: DuckgramCustomStatus[] = Array.isArray(raw) ? raw : (Array.isArray(raw?.statuses) ? raw.statuses : []);
    if(!statuses.length) return null;

    let names: string[] = [];
    try {
      names = (getPeerActiveUsernames(peer) ?? []).map((x) => String(x).toLowerCase());
    } catch(_e) {}
    if(peer && (peer as any).username) {
      names.push(String((peer as any).username).toLowerCase());
    }

    const ids: string[] = [];
    try {
      if(peerId !== undefined && peerId !== null) ids.push(String(peerId));
    } catch(_e) {}
    try {
      if(peer && (peer as any).id !== undefined && (peer as any).id !== null) {
        const id = (peer as any).id;
        ids.push(String(id));
        if(typeof id.toUserId === 'function') ids.push(String(id.toUserId()));
        if(typeof id.toPeerId === 'function') ids.push(String(id.toPeerId()));
      }
    } catch(_e) {}

    for(const s of statuses) {
      if(!s || s.enabled === false || !s.sticker) continue;

      const su = Array.isArray(s.usernames) ? s.usernames : (s.username ? [s.username] : []);
      if(su.some((u) => names.includes(String(u).replace(/^@/, '').toLowerCase()))) return s;

      const si = Array.isArray(s.userIds) ? s.userIds : (s.userId !== undefined ? [s.userId] : []);
      if(si.some((id) => ids.includes(String(id)))) return s;
    }
  } catch(_e) {}
  return null;
}

export function createDuckgramCustomStatusElement(status: DuckgramCustomStatus): HTMLElement {
  const el = document.createElement('img');
  el.className = 'emoji-status duckgram-exclusive-sticker';
  el.src = status.sticker;
  el.alt = status.title || 'status';
  if(status.title) el.title = status.title;
  return el;
}

export function isDuckgramExclusivePeer(peer: User | Chat | undefined): boolean {
  if(!DUCKGRAM_LEGACY_STATUS_ENABLED || !peer) return false;

  const username = getPeerActiveUsernames(peer)[0];
  return !!username && DUCKGRAM_EXCLUSIVE_USERNAMES.has(username.toLowerCase());
}
