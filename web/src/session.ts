// Settings + the local secp256k1 key in localStorage (dev tool).
import { generatePrivateKey, privateKeySigner } from '@pritzlaff/relay-client';

export type Settings = { server: string; db: string };

const DEV = !!import.meta.env?.DEV;
const KEY = 'relay-web';

const DEFAULTS: Settings = {
  server: DEV ? 'ws://127.0.0.1:3025' : 'wss://maincloud.spacetimedb.com',
  db: 'aaronp-relay',
};

type Stored = { settings?: Partial<Settings>; key?: string };

function read(): Stored {
  try { return JSON.parse(localStorage.getItem(KEY) ?? '{}'); } catch { return {}; }
}
function write(patch: Stored) {
  try { localStorage.setItem(KEY, JSON.stringify({ ...read(), ...patch })); } catch {}
}

export const loadSettings = (): Settings => ({ ...DEFAULTS, ...read().settings });
export const saveSettings = (settings: Settings) => write({ settings });

/** The stored key, or a fresh one (stored) on first use. */
export function loadKey(): string {
  const k = read().key;
  if (k) return k;
  const fresh = generatePrivateKey();
  write({ key: fresh });
  return fresh;
}

export function saveKey(hex: string): void {
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(hex)) throw new Error('invalid key');
  try { privateKeySigner(hex); } catch { throw new Error('invalid key'); } // not a valid curve scalar
  write({ key: hex });
}

// Chat identity for Rooms: separate from the relay login key, so a link view never touches that.
const CHAT_KEY = 'relay.chatKey';
export function loadChatKey(): string {
  try {
    const k = localStorage.getItem(CHAT_KEY);
    if (k) return k;
  } catch {}
  return newChatKey();
}
export function newChatKey(): string {
  const k = generatePrivateKey();
  try { localStorage.setItem(CHAT_KEY, k); } catch {}
  return k;
}

export type RoomLink = { phrase: string; code: string; server: string; db: string };
export function roomLink(base: string, l: RoomLink): string {
  return `${base}#${new URLSearchParams({ room: l.phrase, code: l.code, server: l.server, db: l.db })}`;
}
export function parseRoomLink(hash: string): RoomLink | null {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  const phrase = p.get('room');
  if (!phrase) return null;
  return { phrase, code: p.get('code') ?? '', server: p.get('server') || DEFAULTS.server, db: p.get('db') || DEFAULTS.db };
}

const rand = (chars: string, n: number) =>
  Array.from(crypto.getRandomValues(new Uint32Array(n)), x => chars[x % chars.length]).join('');
export const randomPhrase = () => 'room-' + rand('abcdefghijklmnopqrstuvwxyz0123456789', 6);
export const randomCode = () => rand('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', 8);
