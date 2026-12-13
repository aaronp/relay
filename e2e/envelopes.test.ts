import { afterAll, beforeAll, expect, test } from 'bun:test';
import { sendRaw, setup } from './harness';
import { connect, generatePrivateKey, messageText, privateKeySigner, sealEnvelope } from '../client/src';

let env: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { env = await setup(); });
afterAll(() => env?.teardown());

const utf8 = (s: string) => new TextEncoder().encode(s);
const identity = () => privateKeySigner(generatePrivateKey());

test('signed text and binary round-trip on a permissioned topic', async () => {
  const { client, address } = await env.user();
  env.keys('env.rt', 'write', [address]);
  env.keys('env.rt', 'read', [address]);
  const bin = Uint8Array.from([0, 255, 1]);
  await client.send('env.rt', 'hi');
  await client.send('env.rt', bin, { contentType: 'application/octet-stream' });
  const [a, b, ...rest] = await client.pull('env.rt');
  expect(rest).toEqual([]);
  for (const m of [a, b]) {
    expect(m.signed).toBe(true);
    expect(m.publicKey).toBe(address);
    expect(m.signedAt).toBeInstanceOf(Date);
    expect(m.topic).toBe('env.rt');
    expect(m.group).toBe('env');
  }
  expect(messageText(a)).toBe('hi');
  expect(a.contentType).toBe('text/plain; charset=utf-8');
  expect(b.bytes).toEqual(bin);
  expect(b.contentType).toBe('application/octet-stream');
});

test('legacy raw payload reads unsigned', async () => {
  env.keys('env.raw', 'write', ['*']);
  env.keys('env.raw', 'read', ['*']);
  await (await env.anon()).send('env.raw', utf8('raw'));
  const [m, ...rest] = await (await env.anon()).pull('env.raw');
  expect(rest).toEqual([]);
  expect(m).toMatchObject({ signed: false, publicKey: 'anonymous', sender: 'anonymous' });
  expect(m.digest).toMatch(/^[0-9a-f]{64}$/);
  expect(messageText(m)).toBe('raw');
});

test('a frame reposted by another sender is dropped', async () => {
  const signerA = identity();
  const a = await connect({ uri: env.uri, db: env.db, signer: signerA });
  try {
    const b = await env.user();
    env.keys('env.re', 'write', [a.address!, b.address]);
    env.keys('env.re', 'read', ['*']);
    const frame = await sealEnvelope('env.re', signerA, utf8('mine'));
    await sendRaw(b.client, 'env.re', frame);
    await sendRaw(a, 'env.re', frame);
    const msgs = await (await env.anon()).pull('env.re');
    expect(msgs.map(m => [messageText(m), m.sender, m.publicKey])).toEqual([['mine', a.address, a.address]]);
  } finally {
    a.close();
  }
});

test('raw payload starting with the magic is dropped, not fatal', async () => {
  env.keys('env.magic', 'write', ['*']);
  env.keys('env.magic', 'read', ['*']);
  const anon = await env.anon();
  await anon.send('env.magic', Uint8Array.from([0x00, 0x72, 0x6c, 0x79, 0x01, 0xff]));
  await anon.send('env.magic', utf8('after'));
  expect((await anon.pull('env.magic')).map(messageText)).toEqual(['after']);
});

test('empty body round-trips', async () => {
  const { client, address } = await env.user();
  env.keys('env.empty', 'write', [address]);
  env.keys('env.empty', 'read', [address]);
  await client.send('env.empty', '');
  const msgs = await client.pull('env.empty');
  expect(msgs).toHaveLength(1);
  expect(msgs[0].signed).toBe(true);
  expect(msgs[0].bytes.length).toBe(0);
});

test('frame overhead counts toward the limit', async () => {
  const { client, address } = await env.user();
  env.keys('env.big', 'write', [address]);
  await expect(client.send('env.big', new Uint8Array(65400))).rejects.toThrow(/payload too large \(\d+ > 65536 bytes\)/);
});

test('room bodies: binary and text', async () => {
  const a = await (await env.anon()).shared('env room', { identity: identity() });
  const b = await (await env.anon()).shared('env room', { identity: identity() });
  const bin = Uint8Array.from([1, 2, 3]);
  await a.send(bin, { contentType: 'application/x-test' });
  await a.send('text too');
  const [m, t] = await b.pull();
  expect(m.bytes).toEqual(bin);
  expect(m).toMatchObject({ contentType: 'application/x-test', group: '', topic: a.address, signed: true, sender: 'anonymous' });
  expect(messageText(t)).toBe('text too');
});
