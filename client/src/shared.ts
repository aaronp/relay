import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { openEnvelope, sealEnvelope, type Opened } from './envelope';
import { privateKeySigner, type Signer } from './signer';

export type SharedKeys = { address: string; roomKey: string; aesKey: Uint8Array };

const enc = new TextEncoder();
const sha = (s: Uint8Array | string) => bytesToHex(sha256(s));

export function normalizePhrase(phrase: string): string {
  const p = phrase.trim().normalize('NFC').toLowerCase();
  if (!p) throw new Error('phrase is required');
  return p;
}

export const normalizeCode = (code = ''): string => code.trim().normalize('NFC');

/** The text a room key signs to authorise one post; identical to the module's. */
export const sharedPostText = (address: string, payloadSha256Hex: string): string =>
  `relay shared post\ntopic: ${address}\npayload: ${payloadSha256Hex}`;

export async function deriveShared(phrase: string, code?: string): Promise<SharedKeys> {
  // WebCrypto PBKDF2: noble's pure-JS version takes ~3s for 600k iterations, this is native.
  const pw = await crypto.subtle.importKey('raw', enc.encode(`${normalizePhrase(phrase)}\n${normalizeCode(code)}`), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('relay shared topic v1'), iterations: 600000 }, pw, 512));
  const n = secp256k1.CURVE.n;
  const d = (BigInt('0x' + bytesToHex(bits.slice(0, 32))) % (n - 1n)) + 1n;
  const roomKey = '0x' + d.toString(16).padStart(64, '0');
  return { address: privateKeySigner(roomKey).address, roomKey, aesKey: bits.slice(32) };
}

const aes = (k: SharedKeys, use: 'encrypt' | 'decrypt') => crypto.subtle.importKey('raw', k.aesKey, 'AES-GCM', false, [use]);

export async function sealMessage(keys: SharedKeys, identity: Signer, body: Uint8Array,
  opts?: { contentType?: string; sentAt?: number }): Promise<{ payload: Uint8Array; roomSig: string }> {
  const frame = await sealEnvelope(keys.address, identity, body, opts);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aes(keys, 'encrypt'), frame));
  const payload = new Uint8Array([...iv, ...ct]);
  const roomSig = await privateKeySigner(keys.roomKey).signMessage(sharedPostText(keys.address, sha(payload)));
  return { payload, roomSig };
}

/** Decrypts and verifies the frame inside (topic = the room address); null (never throws) when anything is wrong. */
export async function openMessage(keys: SharedKeys, payload: Uint8Array): Promise<Opened | null> {
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: payload.slice(0, 12) }, await aes(keys, 'decrypt'), payload.slice(12));
    return openEnvelope(keys.address, new Uint8Array(plain));
  } catch {
    return null;
  }
}
