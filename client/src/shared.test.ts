import { expect, test } from 'bun:test';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { recoverAddress } from '../../module/src/keys';
import { generatePrivateKey, privateKeySigner } from './signer';
import { deriveShared, openMessage, sealMessage, sharedPostText, type Inner, type SharedKeys } from './shared';

const sha = (b: Uint8Array | string) => bytesToHex(sha256(b));
const enc = new TextEncoder();
const PIN_TEST = '0xe59aee638c5d0b56e390eb9ebcffe2c7dfe4fe4c'; // pinned: never change
const PIN_TEST_CODE = '0x68b85d2f8c16380aaadf03c7a3189f223639ff31'; // pinned: never change

// Encrypts arbitrary inner JSON the way sealMessage does, for tamper cases.
async function encrypt(k: SharedKeys, plain: string): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey('raw', k.aesKey, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plain)));
  return new Uint8Array([...iv, ...ct]);
}
const signed = async (addr: string, content: string, over: Partial<Inner> = {}): Promise<Inner> => {
  const who = privateKeySigner(generatePrivateKey());
  const hash = sha(JSON.stringify([addr, 1, content]));
  return { v: 1, publicKey: who.address, sentAt: 1, content, hash, signature: await who.signMessage(hash), ...over };
};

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
  const a = await sealMessage(k, me, 'héllo 👋 世界');
  const b = await sealMessage(k, me, 'héllo 👋 世界');
  expect(a.payload).not.toEqual(b.payload);
  expect(a.payload.length).toBeGreaterThan(12);
  const got = await openMessage(k, a.payload);
  expect(got?.content).toBe('héllo 👋 世界');
  expect(got?.publicKey).toBe(me.address);
  expect(recoverAddress(sharedPostText(k.address, sha(a.payload)), a.roomSig)).toBe(k.address);
});

test('tampering returns null', async () => {
  const k = await deriveShared('tamper');
  const other = await deriveShared('tamper2');
  const { payload } = await sealMessage(k, privateKeySigner(generatePrivateKey()), 'hi');
  const flipped = payload.slice();
  flipped[20] ^= 1;
  expect(await openMessage(k, flipped)).toBeNull();
  expect(await openMessage(other, payload)).toBeNull();
  const good = await signed(k.address, 'hi');
  expect(await openMessage(k, await encrypt(k, JSON.stringify(good)))).not.toBeNull();
  expect(await openMessage(k, await encrypt(k, JSON.stringify({ ...good, content: 'changed' })))).toBeNull();
  expect(await openMessage(k, await encrypt(k, JSON.stringify(await signed(other.address, 'hi'))))).toBeNull();
  expect(await openMessage(k, await encrypt(k, JSON.stringify({ ...good, v: 2 })))).toBeNull();
  expect(await openMessage(k, await encrypt(k, 'not json'))).toBeNull();
  expect(await openMessage(k, new Uint8Array(3))).toBeNull();
});

test('wrong types and mismatched publicKey return null; publicKey is the recovered address', async () => {
  const k = await deriveShared('types');
  const who = privateKeySigner(generatePrivateKey());
  const content = { a: 1 }; // hashes fine via JSON.stringify, but is not a string
  const hash = sha(JSON.stringify([k.address, 1, content]));
  const objMsg = { v: 1, publicKey: who.address, sentAt: 1, content, hash, signature: await who.signMessage(hash) };
  expect(await openMessage(k, await encrypt(k, JSON.stringify(objMsg)))).toBeNull();
  const good = await signed(k.address, 'hi');
  expect(await openMessage(k, await encrypt(k, JSON.stringify({ ...good, publicKey: privateKeySigner(generatePrivateKey()).address })))).toBeNull();
  expect(await openMessage(k, await encrypt(k, JSON.stringify({ ...good, sentAt: '1' })))).toBeNull();
  expect(await openMessage(k, await encrypt(k, 'null'))).toBeNull();
  const upper = await openMessage(k, await encrypt(k, JSON.stringify({ ...good, publicKey: good.publicKey.toUpperCase().replace('0X', '0x') })));
  expect(upper?.publicKey).toBe(good.publicKey.toLowerCase());
});
