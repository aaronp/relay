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
