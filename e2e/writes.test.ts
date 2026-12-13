import { afterAll, beforeAll, expect, test } from 'bun:test';
import { sendRaw, setup } from './harness';

let env: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { env = await setup(); });
afterAll(() => env?.teardown());

const enc = (s: string) => new TextEncoder().encode(s);

test('send needs a write key', async () => {
  const { client, address } = await env.user();
  await expect(client.send('g.t', enc('hi'))).rejects.toThrow('write to g.t is not permitted');
  env.keys('g.t', 'write', [address]);
  await client.send('g.t', enc('hi'));
});

test('"*" lets an unproven connection send; sender is "anonymous"', async () => {
  env.keys('open.t', 'write', ['*']);
  env.keys('open.t', 'read', ['*']);
  const a = await env.anon();
  await a.send('open.t', enc('yo'));
  const msgs = await a.pull('open.t');
  expect(msgs.map(m => m.sender)).toEqual(['anonymous']);
});

test('first send creates the topic; listTopics shows it', async () => {
  const { client, address } = await env.user();
  env.keys('new.t', 'write', [address]);
  expect(await client.listTopics('new')).toEqual([]);
  await client.send('new.t', enc('x'));
  expect(await client.listTopics('new')).toEqual([
    expect.objectContaining({ address: 'new.t', name: 't', group: 'new' }),
  ]);
  expect((await client.listTopics()).map(t => t.address)).toContain('new.t'); // no group: every topic
});

test('checksummed fixed key matches', async () => {
  const { client, address } = await env.user();
  env.keys('g.cs', 'write', ['0x' + address.slice(2).toUpperCase()]);
  await client.send('g.cs', enc('x'));
});

test('send rejects invalid names before fetching', async () => {
  const { client } = await env.user();
  for (const bad of ['a/../b', 'x.y?z', ''])
    await expect(client.send(bad, enc('x'))).rejects.toThrow(`invalid name "${bad}"`);
});

test('payload size limits', async () => {
  const { client, address } = await env.user();
  env.keys('g.big', 'write', [address]);
  await sendRaw(client, 'g.big', new Uint8Array(0));
  await sendRaw(client, 'g.big', new Uint8Array(65536));
  await expect(sendRaw(client, 'g.big', new Uint8Array(65537))).rejects.toThrow('payload too large (65537 > 65536 bytes)');
});

test('removing a write key stops sends', async () => {
  const { client, address } = await env.user();
  env.keys('cut.t', 'write', [address]);
  await client.send('cut.t', enc('ok'));
  env.keys('cut.t', 'write', []);
  await expect(client.send('cut.t', enc('no'))).rejects.toThrow('write to cut.t is not permitted');
});
