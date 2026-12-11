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
  const signature = await signer.signMessage(loginText(other));
  // ecrecover over this connection's login text yields an unrelated address, so the replay can't claim the signer's.
  // (The server can't tell it apart from a valid proof of that unrelated address, so it doesn't say `bad signature`.)
  await c.conn.reducers.prove({ signature });
  const got = await sessionAddress(c);
  expect(got).toMatch(/^0x[0-9a-f]{40}$/);
  expect(got).not.toBe(signer.address);
});

test('failed re-prove keeps the session', async () => {
  const { client, address } = await env.user();
  await expect(client.conn.reducers.prove({ signature: '0xjunk' })).rejects.toThrow('bad signature');
  expect(await sessionAddress(client)).toBe(address);
});

test('connect rejects with the server reason when prove fails', async () => {
  const signer = { address: '0x' + '00'.repeat(20), signMessage: async () => '0xjunk' };
  await expect(connect({ uri: env.uri, db: env.db, signer })).rejects.toThrow('bad signature');
});
