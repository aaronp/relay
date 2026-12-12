// Pure helpers for secp256k1 login proofs and key-list permissions.
// Runs in the SpacetimeDB JS runtime: no Node/Bun APIs.
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex } from '@noble/hashes/utils';

const enc = new TextEncoder();

/** The text a client signs to prove a key. host and db bind it to one relay, so a hostile server can't replay it. */
export const loginText = ({ host, db, identity }: { host: string; db: string; identity: string }): string =>
  `relay login\nhost: ${host}\ndb: ${db}\nidentity: ${identity}`;

/** EIP-191 personal_sign recovery; returns lowercased 0x address. */
export function recoverAddress(text: string, signatureHex: string): string {
  try {
    const hex = signatureHex.trim().replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]{130}$/.test(hex)) throw 0;
    const v = parseInt(hex.slice(128), 16);
    if (v !== 0 && v !== 1 && v !== 27 && v !== 28) throw 0;
    const sig = secp256k1.Signature.fromCompact(hex.slice(0, 128)).addRecoveryBit(v % 27 === 0 ? 0 : 1);
    const body = enc.encode(text);
    const msg = new Uint8Array([...enc.encode(`\x19Ethereum Signed Message:\n${body.length}`), ...body]);
    const pub = sig.recoverPublicKey(keccak_256(msg)).toRawBytes(false);
    return '0x' + bytesToHex(keccak_256(pub.slice(1)).slice(-20));
  } catch {
    throw new Error('bad signature');
  }
}

export const fillUrl = (pattern: string, topic: string, action: 'read' | 'write'): string =>
  pattern.replaceAll('{topic}', encodeURIComponent(topic)).replaceAll('{action}', action);

export const normalizeKeys = (keys: string[]): string[] =>
  [...new Set(keys.map((k) => k.trim().toLowerCase()).filter((k) => k))];

/** Trimmed, lowercased 0x address, or null when it isn't one. */
export const normalizeAddress = (s: string): string | null => {
  const a = s.trim().toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(a) ? a : null;
};

/** Only 200 + JSON array of strings counts; anything else is an empty (deny) list. */
export function parseKeyList(status: number, body: string): string[] {
  if (status !== 200) return [];
  try {
    const j = JSON.parse(body);
    return Array.isArray(j) && j.every((x) => typeof x === 'string') ? normalizeKeys(j) : [];
  } catch {
    return [];
  }
}

export const listAllows = (keys: string[], who: string | undefined): boolean =>
  keys.includes('*') || (who !== undefined && keys.includes(who));

/** The text a shared-topic room key signs to authorise one post. */
export const sharedPostText = (address: string, payloadSha256Hex: string): string =>
  `relay shared post\ntopic: ${address}\npayload: ${payloadSha256Hex}`;
