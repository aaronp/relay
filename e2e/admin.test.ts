import { afterAll, beforeAll, expect, test } from 'bun:test';
import { setup } from './harness';

let env: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { env = await setup(); });
afterAll(() => env?.teardown());

const enc = (s: string) => new TextEncoder().encode(s);

test('non-admin gets "admin only"', async () => {
  const { client } = await env.user();
  await expect(client.admin.setConfig('', 60)).rejects.toThrow('admin only');
  await expect(client.admin.setTopicKeys('a.b', 'read', ['*'])).rejects.toThrow('admin only');
  await expect(client.admin.createTopic('a.b')).rejects.toThrow('admin only');
  expect(await client.admin.isAdmin()).toBe(false);
  await expect(client.admin.config()).rejects.toThrow('admin only');
  expect(await client.admin.topics()).toEqual([]);  // no stats/keys leak; topics() returns [] for non-admins
});

test('unproven connection gets "admin only"', async () => {
  const a = await env.anon();
  await expect(a.admin.createTopic('a.b')).rejects.toThrow('admin only');
});

test('added admin can manage; removal takes effect on the open connection', async () => {
  const { client, address } = await env.user();
  env.addAdmin(address.toUpperCase().replace('0X', '0x')); // checksum-ish case still matches
  expect(await client.admin.isAdmin()).toBe(true);
  await client.admin.setConfig('https://example.invalid/{topic}/{action}', 30);
  expect(await client.admin.config()).toEqual({ permissionUrl: 'https://example.invalid/{topic}/{action}', cacheSecs: 30 });
  await client.admin.setTopicKeys('adm.t', 'write', [address]);
  env.removeAdmin(address);
  expect(await client.admin.isAdmin()).toBe(false);
  await expect(client.admin.createTopic('adm.u')).rejects.toThrow('admin only');
});

test('add_admin is publisher only and validates', async () => {
  const { client } = await env.user();
  await expect(client.conn.reducers.addAdmin({ address: client.address! })).rejects.toThrow('publisher only');
  expect(() => env.addAdmin('bob')).toThrow('invalid address "bob"');
  expect(() => env.addAdmin('0x123')).toThrow('invalid address "0x123"');
});

test('create_topic shows before any message; repeat is a no-op; bad name rejected', async () => {
  const { client, address } = await env.user();
  env.addAdmin(address);
  await client.admin.createTopic('pre.t');
  await client.admin.createTopic('pre.t');
  expect(await client.listTopics('pre')).toEqual([expect.objectContaining({ address: 'pre.t' })]);
  await expect(client.admin.createTopic('nodot')).rejects.toThrow('invalid name "nodot"');
});

test('stats count accepted sends only; topics() shows perms', async () => {
  const { client, address } = await env.user();
  env.addAdmin(address);
  const other = await env.user();
  await client.admin.setTopicKeys('st.t', 'write', [address]);
  await client.send('st.t', enc('hello'));
  await client.send('st.t', enc('hi'));
  await expect(other.client.send('st.t', enc('nope'))).rejects.toThrow('not permitted');
  const t = (await client.admin.topics()).find(t => t.address === 'st.t')!;
  expect(t).toMatchObject({ messages: 2, bytes: 7, write: [address], read: undefined });
});
