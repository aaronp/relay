import { afterAll, beforeAll, expect, test } from 'bun:test';
import { type Client, type Envelope } from '../client/src';
import { setup } from './harness';

let env: Awaited<ReturnType<typeof setup>>;
const enc = (s: string) => new TextEncoder().encode(s);
const text = (e: Envelope) => `${e.group}.${e.topic}:${new TextDecoder().decode(e.payload)}`;

const until = async (cond: () => boolean, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (cond()) return true;
  return cond();
};

let writer: Client;
let writerAddress: string;
let topicN = 0;
/** A fresh topic (created by a first send) readable by anyone, writable by writer. */
async function topic(first: string) {
  const addr = `g.t${++topicN}`;
  env.keys(addr, 'write', [writerAddress]);
  env.keys(addr, 'read', ['*']);
  await writer.send(addr, enc(first));
  return addr;
}
const reader = async () => (await env.user()).client;

beforeAll(async () => {
  env = await setup();
  ({ client: writer, address: writerAddress } = await env.user());
});
afterAll(() => env?.teardown());

test('one stream follows topics as they are added and removed', async () => {
  const [a, b] = [await topic('a0'), await topic('b0')];
  const got: string[] = [];
  const s = (await reader()).stream(e => got.push(text(e)));

  s.add(a);
  await writer.send(a, enc('a1'));
  expect(await until(() => got.includes(`${a}:a1`))).toBe(true);
  await writer.send(b, enc('not yet'));

  s.add(b); // includes what b already holds
  expect(await until(() => got.includes(`${b}:not yet`))).toBe(true);
  expect(s.topics.sort()).toEqual([a, b].sort());

  s.remove(a);
  await writer.send(a, enc('dropped'));
  await writer.send(b, enc('b2'));
  expect(await until(() => got.includes(`${b}:b2`))).toBe(true);
  await Bun.sleep(300);
  expect(got).not.toContain(`${a}:dropped`);
  expect(s.topics).toEqual([b]);
  s.close();
});

test('existing messages arrive in id order, each once', async () => {
  const addr = await topic('1');
  for (const m of ['2', '3', '4', '5']) await writer.send(addr, enc(m));
  const got: string[] = [];
  const s = (await reader()).stream(e => got.push(text(e)));
  s.add(addr);
  s.add(addr); // a second add of the same topic changes nothing
  expect(await until(() => got.length >= 5)).toBe(true);
  await Bun.sleep(300);
  expect(got).toEqual(['1', '2', '3', '4', '5'].map(m => `${addr}:${m}`));
});

test("from 'now' skips history and delivers only new messages", async () => {
  const addr = await topic('old');
  const got: string[] = [];
  const r = await reader();
  r.stream(e => got.push(text(e))).add(addr, { from: 'now' });
  await r.pull(addr); // lets the subscription settle before the next send
  await Bun.sleep(300);
  await writer.send(addr, enc('new'));
  expect(await until(() => got.length > 0)).toBe(true);
  expect(got).toEqual([`${addr}:new`]);
});

test('from an id resumes after that message', async () => {
  const addr = await topic('1');
  for (const m of ['2', '3']) await writer.send(addr, enc(m));
  const r = await reader();
  const all = await r.pull(addr);
  const got: string[] = [];
  r.stream(e => got.push(text(e))).add(addr, { from: all[0].id });
  expect(await until(() => got.length >= 2)).toBe(true);
  await writer.send(addr, enc('4'));
  expect(await until(() => got.length >= 3)).toBe(true);
  expect(got).toEqual([`${addr}:2`, `${addr}:3`, `${addr}:4`]);
});

test('removing and immediately re-adding replays from the requested position', async () => {
  const addr = await topic('m');
  const got: string[] = [];
  const s = (await reader()).stream(e => got.push(text(e)));
  s.add(addr);
  expect(await until(() => got.length === 1)).toBe(true);
  s.remove(addr);
  s.add(addr); // the first subscription's rows may still be cached at this point
  expect(await until(() => got.length === 2)).toBe(true);
  expect(got).toEqual([`${addr}:m`, `${addr}:m`]);
});

test('two streams on one connection each get history and new messages', async () => {
  const addr = await topic('old');
  const r = await reader();
  const [x, y]: string[][] = [[], []];
  r.stream(e => x.push(text(e))).add(addr);
  expect(await until(() => x.length === 1)).toBe(true);
  r.stream(e => y.push(text(e))).add(addr);
  expect(await until(() => y.length === 1)).toBe(true);
  await writer.send(addr, enc('new'));
  expect(await until(() => x.length === 2 && y.length === 2)).toBe(true);
});

test('adding an unknown topic reports an error', async () => {
  const errs: string[] = [];
  const s = (await reader()).stream(() => {}, e => errs.push(e.message));
  s.add('g.nope');
  expect(await until(() => errs.length === 1)).toBe(true);
  expect(errs[0]).toBe('no such topic g.nope');
  expect(s.topics).toEqual([]);
});

test("adding a topic you can't read delivers nothing and raises no error", async () => {
  const addr = await topic('hidden');
  env.keys(addr, 'read', [writerAddress]);
  const got: string[] = [];
  const errs: string[] = [];
  const s = (await reader()).stream(e => got.push(text(e)), e => errs.push(e.message));
  s.add(addr);
  await writer.send(addr, enc('still hidden'));
  await Bun.sleep(500);
  expect(got).toEqual([]);
  expect(errs).toEqual([]);
  expect(s.topics).toEqual([addr]);
  s.close();
});
