import { afterAll, beforeAll, expect, test } from 'bun:test';
import { setup } from './harness';
import { deriveShared, messageText, generatePrivateKey, privateKeySigner, sealMessage, sharedPostText, type Message } from '../client/src';

let env: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { env = await setup(); });
afterAll(() => env?.teardown());

const utf8 = (s: string) => new TextEncoder().encode(s);
const identity = () => privateKeySigner(generatePrivateKey());
const DEFAULTS = {
  permissioned: { maxPayload: 65536, perMinute: 0, maxStoredBytes: 0, retentionSecs: 0 },
  shared: { maxPayload: 4096, perMinute: 60, maxStoredBytes: 5242880, retentionSecs: 3600 },
};

/** Resolves once `n` messages arrived, or rejects after `ms`. */
const collect = (n: number, ms = 5000) => {
  const got: Message[] = [];
  let done!: () => void;
  const ready = new Promise<void>((resolve, reject) => {
    done = resolve;
    setTimeout(() => reject(new Error(`got ${got.map(messageText)} of ${n} within ${ms}ms`)), ms);
  });
  return { got, ready, onMessage: (m: Message) => { got.push(m); if (got.length >= n) done(); } };
};

test('limits() on a fresh database equals the defaults', async () => {
  expect(await (await env.anon()).limits()).toEqual(DEFAULTS);
});

test('two members exchange messages; sender is the inner identity', async () => {
  const [ia, ib] = [identity(), identity()];
  const a = await (await env.anon()).shared('demo room', { code: 'c0de', identity: ia });
  const b = await (await env.anon()).shared('demo room', { code: 'c0de', identity: ib });
  expect(a.address).toBe(b.address);
  await a.send('hi');
  await b.send('yo');
  expect((await b.pull()).map(m => ({ content: messageText(m), publicKey: m.publicKey }))).toEqual([
    { content: 'hi', publicKey: ia.address.toLowerCase() },
    { content: 'yo', publicKey: ib.address.toLowerCase() },
  ]);
});

test('different code, different room', async () => {
  const a = await (await env.anon()).shared('demo room', { code: 'c0de', identity: identity() });
  const c = await (await env.anon()).shared('demo room', { code: 'other', identity: identity() });
  expect(c.address).not.toBe(a.address);
  expect(await c.pull()).toEqual([]);
});

test('watch on an empty room receives the first post', async () => {
  const room = await (await env.anon()).shared('empty room', { identity: identity() });
  const { got, ready, onMessage } = collect(1);
  const stop = room.watch(onMessage, e => { throw e; });
  await Bun.sleep(300); // let the subscription apply before the topic exists
  await room.send('first');
  await ready;
  stop();
  expect(got.map(messageText)).toEqual(['first']);
});

test('forged and duplicate payloads are dropped', async () => {
  const client = await env.anon();
  const room = await client.shared('forgery room', { identity: identity() });
  const keys = await deriveShared('forgery room');
  const other = await deriveShared('another room');
  // Encrypted with this room's key, inner signed for another topic, valid room signature.
  const { payload } = await sealMessage({ ...keys, address: other.address }, identity(), utf8('forged'));
  const roomSig = await privateKeySigner(keys.roomKey).signMessage(sharedPostText(keys.address, new Bun.CryptoHasher('sha256').update(payload).digest('hex')));
  await client.conn.reducers.sendShared({ address: keys.address, payload, roomSig });
  const dup = await sealMessage(keys, identity(), utf8('twice'));
  await client.conn.reducers.sendShared({ address: keys.address, payload: dup.payload, roomSig: dup.roomSig });
  await client.conn.reducers.sendShared({ address: keys.address, payload: dup.payload, roomSig: dup.roomSig });
  expect((await room.pull()).map(messageText)).toEqual(['twice']);
});

test('oversize content rejects with server text', async () => {
  const room = await (await env.anon()).shared('big room', { identity: identity() });
  await expect(room.send('x'.repeat(4000))).rejects.toThrow(/payload too large/);
});

test('admin limits and usage', async () => {
  const adm = await env.user();
  env.addAdmin(adm.address);
  const l = { maxPayload: 2048, perMinute: 10, maxStoredBytes: 1000000, retentionSecs: 600 };
  await adm.client.admin.setLimits('shared', l);
  try {
    expect((await (await env.anon()).limits()).shared).toEqual(l);
    await (await adm.client.shared('usage room', { identity: identity() })).send('count me');
    expect((await adm.client.admin.usage()).shared.count).toBeGreaterThanOrEqual(1);
    expect(await (await env.anon()).admin.usage()).toEqual({
      permissioned: { count: 0, storedBytes: 0 }, shared: { count: 0, storedBytes: 0 },
    });
  } finally {
    await adm.client.admin.setLimits('shared', DEFAULTS.shared);
  }
});

test('listTopics marks shared topics', async () => {
  const { client, address } = await env.user();
  env.keys('perm.t', 'write', [address]);
  await client.send('perm.t', new Uint8Array(1));
  const room = await client.shared('listed room', { identity: identity() });
  await room.send('here');
  const topics = await client.listTopics();
  expect(topics.find(t => t.address === room.address)?.shared).toBe(true);
  expect(topics.find(t => t.address === 'perm.t')?.shared).toBe(false);
});

test('watch survives cleanup and re-creation', async () => {
  env.admin('set_limits', '"shared"', '4096', '0', '0', '1');
  try {
    const client = await env.anon();
    const room = await client.shared('ephemeral room', { identity: identity() });
    const { got, ready, onMessage } = collect(2, 40_000);
    const stop = room.watch(onMessage, e => { throw e; });
    await room.send('one');
    const until = Date.now() + 30_000;
    while ((await client.listTopics()).some(t => t.address === room.address)) {
      if (Date.now() > until) throw new Error('shared topic not cleaned up within 30s');
      await Bun.sleep(500);
    }
    await room.send('two');
    await ready;
    stop();
    expect(got.map(messageText)).toEqual(['one', 'two']);
  } finally {
    env.admin('set_limits', '"shared"', '4096', '60', '5242880', '3600');
  }
}, 45_000);
