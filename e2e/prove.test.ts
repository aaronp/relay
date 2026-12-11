import { afterAll, beforeAll, expect, test } from 'bun:test';
import { connect, generatePrivateKey, loginText, privateKeySigner, type Client } from '../client/src';
import { setup } from './harness';

let env: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { env = await setup(); });
afterAll(() => env?.teardown());

const sessionAddress = (c: Client) => new Promise<string | undefined>((resolve, reject) => {
  const h = c.conn.subscriptionBuilder()
    .onApplied(() => { const rows = [...c.conn.db.mySession.iter()]; h.unsubscribe(); resolve(rows[0]?.address); })
    .onError(ctx => reject(ctx.event))
    .subscribe('SELECT * FROM my_session');
});

const loginFor = (c: Client, over: { host?: string; db?: string } = {}) =>
  loginText({ host: new URL(env.uri).host, db: env.db, identity: c.conn.identity!.toHexString(), ...over });

test('proved session shows the address', async () => {
  const { client, address } = await env.user();
  expect(address).toMatch(/^0x[0-9a-f]{40}$/);
  expect(await sessionAddress(client)).toBe(address);
});

test('a signature over another identity is rejected', async () => {
  const c = await env.anon();
  const other = 'c2'.repeat(32);
  expect(other).not.toBe(c.conn.identity!.toHexString());
  const signer = privateKeySigner(generatePrivateKey());
  const signature = await signer.signMessage(loginText({ host: new URL(env.uri).host, db: env.db, identity: other }));
  await expect(c.conn.reducers.prove({ address: signer.address, signature })).rejects.toThrow('bad signature');
  expect(await sessionAddress(c)).toBe(undefined);
});

test('a correct signature with a different claimed address is rejected', async () => {
  const c = await env.anon();
  const signature = await privateKeySigner(generatePrivateKey()).signMessage(loginFor(c));
  const address = privateKeySigner(generatePrivateKey()).address;
  await expect(c.conn.reducers.prove({ address, signature })).rejects.toThrow('bad signature');
  expect(await sessionAddress(c)).toBe(undefined);
});

test('failed re-prove keeps the session', async () => {
  const { client, address } = await env.user();
  await expect(client.conn.reducers.prove({ address, signature: '0xjunk' })).rejects.toThrow('bad signature');
  expect(await sessionAddress(client)).toBe(address);
});

test('connect rejects with the server reason when prove fails', async () => {
  const signer = { address: '0x' + '00'.repeat(20), signMessage: async () => '0xjunk' };
  await expect(connect({ uri: env.uri, db: env.db, signer })).rejects.toThrow('bad signature');
});

test('a login signed for another host or db is rejected', async () => {
  const c = await env.anon();
  const signer = privateKeySigner(generatePrivateKey());
  for (const over of [{ host: 'evil.example.com' }, { db: 'other-db' }]) {
    const signature = await signer.signMessage(loginFor(c, over));
    await expect(c.conn.reducers.prove({ address: signer.address, signature })).rejects.toThrow('bad signature');
  }
  expect(await sessionAddress(c)).toBe(undefined);
});

test('prove before set_login fails with "login not configured"', async () => {
  env.admin('set_login', '""', '""');
  try {
    const c = await env.anon();
    const signer = privateKeySigner(generatePrivateKey());
    const signature = await signer.signMessage(loginFor(c));
    await expect(c.conn.reducers.prove({ address: signer.address, signature })).rejects.toThrow('login not configured');
  } finally {
    env.admin('set_login', JSON.stringify(new URL(env.uri).host), JSON.stringify(env.db));
  }
});
