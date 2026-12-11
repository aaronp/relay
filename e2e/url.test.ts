import { afterAll, beforeAll, expect, test } from 'bun:test';
import { setup } from './harness';

let env: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { env = await setup(); });
afterAll(() => env?.teardown());

const enc = (s: string) => new TextEncoder().encode(s);

test('failed fetch denies and fixed keys override the URL', async () => {
  env.admin('set_config', JSON.stringify('https://relay-perms.invalid/{topic}/{action}'), '60');
  const { client, address } = await env.user();
  await expect(client.send('g.unkeyed', enc('x'))).rejects.toThrow('write to g.unkeyed is not permitted');
  env.keys('g.unkeyed', 'write', [address]);
  await client.send('g.unkeyed', enc('x'));
});

// Opt-in: a public endpoint that returns ["*"] for topic e2e.url (procedure HTTP can't reach loopback).
test.skipIf(!process.env.RELAY_TEST_PERMISSION_URL)('public URL grants via fetched list', async () => {
  env.admin('set_config', JSON.stringify(process.env.RELAY_TEST_PERMISSION_URL), '60');
  const { client } = await env.user();
  await client.send('e2e.url', enc('via url'));
  expect((await client.pull('e2e.url')).map(m => new TextDecoder().decode(m.payload))).toEqual(['via url']);
});
