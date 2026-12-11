import { afterAll, beforeAll, expect, test } from 'bun:test';
import { type Client, type Envelope } from '../client/src';
import { setup } from './harness';

let env: Awaited<ReturnType<typeof setup>>;
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (e: Envelope) => new TextDecoder().decode(e.payload);
const sha256Hex = async (b: Uint8Array) =>
  Buffer.from(await crypto.subtle.digest('SHA-256', b)).toString('hex');

const until = async (cond: () => boolean, ms: number) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) if (cond()) return true;
  return cond();
};

let writer: Client;
let writerAddress: string;
const readers: string[] = [];
/** A user on g.r's read list. */
async function reader() {
  const u = await env.user();
  readers.push(u.address);
  env.keys('g.r', 'read', readers);
  return u.client;
}

beforeAll(async () => {
  env = await setup();
  ({ client: writer, address: writerAddress } = await env.user());
  env.keys('g.r', 'write', [writerAddress]);
});
afterAll(() => env?.teardown());

test('reader with a read key sees messages, others see none', async () => {
  await writer.send('g.r', enc('hi'));
  const msgs = await (await reader()).pull('g.r');
  expect(msgs).toHaveLength(1);
  expect(msgs[0].sender).toBe(writerAddress);
  expect(msgs[0].group).toBe('g');
  expect(msgs[0].topic).toBe('r');
  expect(msgs[0].digest).toBe(await sha256Hex(enc('hi')));
  expect(msgs[0].payload).toEqual(enc('hi'));
  expect(msgs[0].sentAt).toBeInstanceOf(Date);
  expect(await (await env.user()).client.pull('g.r')).toEqual([]);
  expect(await (await env.anon()).pull('g.r')).toEqual([]);
});

test('pull paging', async () => {
  const r = await reader();
  await writer.send('g.r', enc('a'));
  await writer.send('g.r', enc('b'));
  const all = await r.pull('g.r');
  const after = await r.pull('g.r', { afterId: all[0].id, limit: 1 });
  expect(after).toEqual([all[1]]);
});

test('watch receives new messages', async () => {
  const got: Envelope[] = [];
  const stop = (await reader()).watch('g.r', e => got.push(e));
  await until(() => got.length > 0, 2000); // existing messages first
  const before = got.length;
  await writer.send('g.r', enc('new'));
  expect(await until(() => got.length === before + 1, 2000)).toBe(true);
  expect(dec(got.at(-1)!)).toBe('new');
  stop();
});

test('removing a read key stops live delivery', async () => {
  const t = 'g.revoke';
  env.keys(t, 'write', [writerAddress]);
  const [a, b] = [await env.user(), await env.user()];
  env.keys(t, 'read', [a.address, b.address]);
  await writer.send(t, enc('1'));
  const [gotA, gotB]: string[][] = [[], []];
  const errs: Error[] = [];
  a.client.watch(t, e => gotA.push(dec(e)), e => errs.push(e));
  b.client.watch(t, e => gotB.push(dec(e)));
  expect(await until(() => gotA.includes('1') && gotB.includes('1'), 3000)).toBe(true);

  env.keys(t, 'read', [b.address]);
  await writer.send(t, enc('2'));
  expect(await until(() => gotB.includes('2'), 3000)).toBe(true);
  await Bun.sleep(2000);
  expect(gotA).toEqual(['1']);
  expect(errs).toEqual([]);
});

test('pull on an unknown topic rejects', async () => {
  await expect((await reader()).pull('g.nope')).rejects.toThrow('no such topic g.nope');
});

test('watch on an unknown topic reports an error', async () => {
  const errs: Error[] = [];
  (await reader()).watch('g.nope', () => {}, e => errs.push(e));
  expect(await until(() => errs.length === 1, 3000)).toBe(true);
  expect(errs[0].message).toBe('no such topic g.nope');
});
