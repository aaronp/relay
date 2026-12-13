import { afterAll, beforeAll, expect, test } from 'bun:test';
import { sendRaw, setup } from './harness';
import { deriveShared, generatePrivateKey, openMessage, privateKeySigner, sealMessage, type Client, type SharedKeys } from '../client/src';

let env: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { env = await setup(); });
afterAll(() => env?.teardown());

const [A, B, C] = await Promise.all(['alpha', 'bravo', 'charlie'].map(p => deriveShared(p, 'e2e')));
const utf8 = (s: string) => new TextEncoder().encode(s);
const signer = () => privateKeySigner(generatePrivateKey());
const post = async (client: Client, keys: SharedKeys, text: string) => {
  const { payload, roomSig } = await sealMessage(keys, signer(), utf8(text));
  await client.conn.reducers.sendShared({ address: keys.address, payload, roomSig });
};
const limits = (e: typeof env, ...v: (string | number)[]) => e.admin('set_limits', ...['"shared"', ...v.map(String)]);
const defaults = () => limits(env, 4096, 60, 5242880, 3600);

test('anyone can post with the room key; stored sender is anonymous even when proven', async () => {
  const { client } = await env.user();
  await post(client, A, 'hello room');
  const msgs = await (await env.anon()).pull(A.address);
  expect(msgs).toHaveLength(1);
  expect(msgs[0]).toMatchObject({ sender: 'anonymous', group: '', topic: A.address });
  expect(new TextDecoder().decode((await openMessage(A, msgs[0].bytes))?.body)).toBe('hello room');
});

test('wrong room signature is rejected', async () => {
  const a = await env.anon();
  const { payload, roomSig } = await sealMessage(A, signer(), utf8('x'));
  await expect(a.conn.reducers.sendShared({ address: B.address, payload, roomSig })).rejects.toThrow('bad room signature');
});

test('bad address', async () => {
  const a = await env.anon();
  await expect(a.conn.reducers.sendShared({ address: 'g.t', payload: new Uint8Array(1), roomSig: '0x' }))
    .rejects.toThrow('invalid shared topic "g.t"');
});

test('payload over 4096 bytes is rejected', async () => {
  const a = await env.anon();
  await expect(a.conn.reducers.sendShared({ address: A.address, payload: new Uint8Array(4097), roomSig: '0x' }))
    .rejects.toThrow(/payload too large \(\d+ > 4096 bytes\)/);
});

test('maxPayload 0 means unlimited', async () => {
  limits(env, 0, 60, 5242880, 3600);
  try {
    await post(await env.anon(), B, 'x'.repeat(5000));
  } finally {
    defaults();
  }
});

test('rate budget is shared across rooms', async () => {
  const own = await setup(); // fresh window: earlier posts in this file would count against it
  try {
    limits(own, 4096, 2, 0, 3600);
    const a = await own.anon();
    await post(a, A, '1');
    await post(a, B, '2');
    await expect(post(a, C, '3')).rejects.toThrow(/shared topics are busy; try again in \d+s/);
  } finally {
    own.teardown();
  }
});

test('storage cap', async () => {
  limits(env, 4096, 0, 50, 3600);
  try {
    await expect(post(await env.anon(), A, 'too big for 50 bytes')).rejects.toThrow('shared topics are full; try again later');
  } finally {
    defaults();
  }
});

test('cleanup removes expired messages and empty shared topics', async () => {
  limits(env, 4096, 0, 0, 1);
  try {
    const a = await env.anon();
    await post(a, C, 'short-lived');
    const until = Date.now() + 30_000;
    while ((await a.listTopics()).some(t => t.address === C.address)) {
      if (Date.now() > until) throw new Error('shared topic not cleaned up within 30s');
      await Bun.sleep(500);
    }
    // The client's pull rejects for a topic that doesn't exist (it doesn't return []).
    await expect(a.pull(C.address)).rejects.toThrow(`no such topic ${C.address}`);
  } finally {
    defaults();
  }
}, 40_000);

test('set_limits is admin only and validates', async () => {
  const { client } = await env.user();
  await expect(client.conn.reducers.setLimits({
    kind: 'shared', maxPayload: 4096, perMinute: 60, maxStoredBytes: 5242880n, retentionSecs: 3600,
  })).rejects.toThrow('admin only');
  expect(() => env.admin('set_limits', '"x"', '4096', '60', '0', '3600')).toThrow('kind must be permissioned or shared');
  expect(() => limits(env, 4096, 60, 0, 2592001)).toThrow('retentionSecs must be at most 2592000');
});

test('permissioned send unchanged', async () => {
  const { client, address } = await env.user();
  env.keys('perm.big', 'write', [address]);
  await sendRaw(client, 'perm.big', new Uint8Array(65536));
  await expect(sendRaw(client, 'perm.big', new Uint8Array(65537))).rejects.toThrow('payload too large (65537 > 65536 bytes)');
});

test('shared topics ignore the permission URL', async () => {
  env.admin('set_config', '"http://127.0.0.1:9/{topic}/{action}"', '60');
  env.admin('create_topic', '"url.t"'); // a permissioned topic, so a refresh_reads tick leaves an acl row behind
  try {
    const a = await env.anon();
    await post(a, B, 'via url config');
    expect((await a.pull(B.address)).length).toBeGreaterThan(0);
    const until = Date.now() + 30_000;
    let acl = env.sql('SELECT * FROM acl');
    while (!acl.includes('read url.t')) {
      if (Date.now() > until) throw new Error('refresh_reads never ran');
      await Bun.sleep(500);
      acl = env.sql('SELECT * FROM acl');
    }
    expect(acl).not.toContain(B.address);
  } finally {
    env.admin('set_config', '""', '60');
  }
}, 40_000);

// Raw subscribe to admin_usage; returns how many rows it cached.
const usageCount = (client: Client) => new Promise<number>((resolve, reject) => {
  const h = client.conn.subscriptionBuilder()
    .onApplied(() => { const n = [...client.conn.db.adminUsage.iter()].length; h.unsubscribe(); resolve(n); })
    .onError(() => reject(new Error('subscription failed')))
    .subscribe(['SELECT * FROM admin_usage']);
});

test('admin_usage is admin only', async () => {
  const adm = await env.user();
  env.addAdmin(adm.address);
  await post(adm.client, A, 'count me');
  expect(await usageCount(adm.client)).toBeGreaterThan(0);
  expect(await usageCount(await env.anon())).toBe(0);
  expect(await usageCount((await env.user()).client)).toBe(0);
});
