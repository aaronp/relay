import { expect, test } from 'bun:test';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { recoverAddress } from '../../module/src/keys';
import { sealEnvelope } from './envelope';
import { generatePrivateKey, privateKeySigner } from './signer';
import { deriveShared, openMessage, sealMessage, sharedPostText, type SharedKeys } from './shared';

const sha = (b: Uint8Array | string) => bytesToHex(sha256(b));
const enc = new TextEncoder();
const PIN_TEST = '0xe59aee638c5d0b56e390eb9ebcffe2c7dfe4fe4c'; // pinned: never change
const PIN_TEST_CODE = '0x68b85d2f8c16380aaadf03c7a3189f223639ff31'; // pinned: never change

// Encrypts arbitrary bytes the way sealMessage does, for tamper cases.
async function encrypt(k: SharedKeys, plain: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey('raw', k.aesKey, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
  return new Uint8Array([...iv, ...ct]);
}

test('derivation is pinned and normalised', async () => {
  const [a, b, c, d, e] = await Promise.all([
    deriveShared('test'), deriveShared('test', 'x7Kq'), deriveShared(' Test '), deriveShared('test', 'A'), deriveShared('test', 'a'),
  ]);
  expect(a.address).toBe(PIN_TEST);
  expect(b.address).toBe(PIN_TEST_CODE);
  expect(a.address).not.toBe(b.address);
  expect(c.address).toBe(a.address);
  expect(d.address).not.toBe(e.address);
  await expect(deriveShared('  ')).rejects.toThrow('phrase is required');
});

test('round trip, iv, room signature', async () => {
  const k = await deriveShared('rt');
  const me = privateKeySigner(generatePrivateKey());
  const body = enc.encode('héllo 👋 世界');
  const a = await sealMessage(k, me, body, { contentType: 'text/plain; charset=utf-8' });
  const b = await sealMessage(k, me, body, { contentType: 'text/plain; charset=utf-8' });
  expect(a.payload).not.toEqual(b.payload);
  expect(a.payload.length).toBeGreaterThan(12);
  const got = await openMessage(k, a.payload);
  expect(got?.body).toEqual(body);
  expect(got?.contentType).toBe('text/plain; charset=utf-8');
  expect(got?.publicKey).toBe(me.address);
  expect(recoverAddress(sharedPostText(k.address, sha(a.payload)), a.roomSig)).toBe(k.address);
  const bin = Uint8Array.from({ length: 256 }, (_, i) => i);
  expect((await openMessage(k, (await sealMessage(k, me, bin)).payload))?.body).toEqual(bin);
});

test('tampering returns null', async () => {
  const k = await deriveShared('tamper');
  const other = await deriveShared('tamper2');
  const me = privateKeySigner(generatePrivateKey());
  const { payload } = await sealMessage(k, me, enc.encode('hi'));
  const flipped = payload.slice();
  flipped[20] ^= 1;
  expect(await openMessage(k, flipped)).toBeNull();
  expect(await openMessage(other, payload)).toBeNull();
  expect(await openMessage(k, await encrypt(k, await sealEnvelope(k.address, me, enc.encode('hi'))))).not.toBeNull();
  expect(await openMessage(k, await encrypt(k, await sealEnvelope(other.address, me, enc.encode('hi'))))).toBeNull();
  expect(await openMessage(k, new Uint8Array(3))).toBeNull();
});
