import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from './harness';

let env: Awaited<ReturnType<typeof setup>>;
const HOME = mkdtempSync(join(tmpdir(), 'relay-home-'));
const MAIN = new URL('../cli/src/main.ts', import.meta.url).pathname;

beforeAll(async () => { env = await setup(); });
afterAll(() => env?.teardown());

async function relay(...args: string[]) {
  const p = Bun.spawn(['bun', MAIN, ...args], {
    env: { ...process.env, HOME, RELAY_SERVER: env.uri, RELAY_DB: env.db, RELAY_NO_UPDATE_CHECK: '1' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { stdout, stderr, code };
}

const ok = async (...a: string[]) => {
  const r = await relay(...a);
  expect(r.stderr).toBe('');
  expect(r.code).toBe(0);
  return r.stdout;
};

test('key new then key show prints a 0x address', async () => {
  await ok('key', 'new');
  expect((await ok('key', 'show')).trim()).toMatch(/^0x[0-9a-f]{40}$/);
});

test('key new refuses to overwrite', async () => {
  const r = await relay('key', 'new');
  expect(r.code).toBe(1);
  expect(r.stderr).toContain('exists (use --force)');
  await ok('key', 'new', '--force');
});

test('send/pull with the CLI key after the publisher grants it', async () => {
  const addr = (await ok('key', 'show')).trim();
  env.keys('cli.t', 'write', [addr]);
  env.keys('cli.t', 'read', [addr]);
  await ok('send', '--topic', 'cli.t', '-m', 'hello world');
  await ok('send', '--topic', 'cli.t', '-m', 'second');
  expect(await ok('pull', '--topic', 'cli.t')).toContain('hello world');
  const json = JSON.parse((await ok('pull', '--topic', 'cli.t', '--json')).trim().split('\n')[0]);
  expect(atob(json.bytes)).toBe('hello world');
  const after = await ok('pull', '--topic', 'cli.t', '--after', json.id);
  expect(after).toContain('second');
  expect(after).not.toContain('hello world');
  const bad = await relay('pull', '--topic', 'cli.t', '--after', 'soon');
  expect(bad.code).toBe(1);
  expect(bad.stderr).toContain('invalid --after "soon"');
});

test('topic list shows the topic', async () => {
  const out = await ok('topic', 'list', '--group', 'cli');
  expect(out).toMatch(/^cli\.t\tlast=\d{4}-/);
});

test('server error goes to stderr with exit 1', async () => {
  const r = await relay('send', '--topic', 'g.t', '-m', 'x');
  expect(r.code).toBe(1);
  expect(r.stderr).toContain('write to g.t is not permitted');
});

test('a missing --key file is an error', async () => {
  const missing = join(HOME, 'nope');
  const r = await relay('send', '--topic', 'cli.t', '-m', 'x', '--key', missing);
  expect(r.code).toBe(1);
  expect(r.stderr).toContain(`key file ${missing} not found`);
});

test('rooms: two chat keys send, pull shows both senders; login key untouched', async () => {
  const [a, b] = [join(HOME, 'chat-a'), join(HOME, 'chat-b')];
  const room = ['--room', 'Cli Room', '--code', 'k3y'];
  const addr = (await ok('room', 'show', ...room)).trim();
  expect(addr).toMatch(/^0x[0-9a-f]{40}$/);
  expect((await ok('room', 'show', '--room', ' cli room ', '--code', 'k3y')).trim()).toBe(addr);
  await ok('send', ...room, '-m', 'from a', '--chat-key', a);
  await ok('send', ...room, '-m', 'from b', '--chat-key', b);
  const lines = (await ok('pull', ...room, '--json')).trim().split('\n').map(l => JSON.parse(l));
  expect(lines.map(l => atob(l.bytes))).toEqual(['from a', 'from b']);
  expect(lines[0].publicKey).not.toBe(lines[1].publicKey);
  const login = (await ok('key', 'show')).trim();
  expect(lines.map(l => l.publicKey)).not.toContain(login);
  expect(await ok('pull', '--room', 'cli room', '--code', 'other')).toBe('');
});

test('rooms: default chat key is created on first use and reused', async () => {
  await ok('send', '--room', 'cli default', '-m', 'one');
  await ok('send', '--room', 'cli default', '-m', 'two');
  const [x, y] = (await ok('pull', '--room', 'cli default')).trim().split('\n').map(l => l.split(' ')[1]);
  expect(x).toMatch(/^0x[0-9a-f]{40}$/);
  expect(y).toBe(x);
});

test('rooms: pull --watch prints a new post', async () => {
  const p = Bun.spawn(['bun', MAIN, 'pull', '--room', 'cli watch', '--watch'], {
    env: { ...process.env, HOME, RELAY_SERVER: env.uri, RELAY_DB: env.db, RELAY_NO_UPDATE_CHECK: '1' },
    stdout: 'pipe', stderr: 'pipe',
  });
  try {
    await Bun.sleep(1500);
    await ok('send', '--room', 'cli watch', '-m', 'live one');
    const reader = p.stdout.getReader();
    let out = '';
    const deadline = Date.now() + 10_000;
    while (!out.includes('live one') && Date.now() < deadline) {
      const { value, done } = await Promise.race([reader.read(), Bun.sleep(500).then(() => ({ value: undefined, done: false }))]);
      if (done) break;
      if (value) out += new TextDecoder().decode(value);
    }
    expect(out).toContain('live one');
  } finally {
    p.kill();
  }
});

test('rooms: --room with --topic is rejected; server errors pass through', async () => {
  const both = await relay('pull', '--room', 'x', '--topic', 'cli.t');
  expect(both.code).toBe(1);
  expect(both.stderr).toContain('use --room or --topic, not both');
  const big = await relay('send', '--room', 'cli big', '-m', 'x'.repeat(5000));
  expect(big.code).toBe(1);
  expect(big.stderr).toMatch(/payload too large \(\d+ > 4096 bytes\)/);
});

test('--file with --type round-trips; binary prints as base64; room --file', async () => {
  const f = join(HOME, 'bin');
  writeFileSync(f, new Uint8Array([0x00, 0xff, 0x10]));
  await ok('send', '--topic', 'cli.t', '--file', f, '--type', 'application/x-bin');
  const last = JSON.parse((await ok('pull', '--topic', 'cli.t', '--json')).trim().split('\n').at(-1)!);
  expect(last.contentType).toBe('application/x-bin');
  expect(last.signed).toBe(true);
  expect([...Buffer.from(last.bytes, 'base64')]).toEqual([0, 255, 16]);
  expect((await ok('pull', '--topic', 'cli.t')).trim().endsWith('base64:AP8Q')).toBe(true);
  await ok('send', '--room', 'cli bin', '--file', f, '--type', 'application/x-bin');
  const r = JSON.parse((await ok('pull', '--room', 'cli bin', '--json')).trim());
  expect(r.contentType).toBe('application/x-bin');
  expect(r.bytes).toBe('AP8Q');
  const t = await relay('send', '--topic', 'cli.t', '-m', 'x', '--type', 'text/html');
  expect(t.code).toBe(1);
  expect(t.stderr).toContain('--type needs --file');
  await ok('send', '--topic', 'cli.t', '--file', f, '--type', 'Text/Plain');
  expect((await ok('pull', '--topic', 'cli.t')).trim().split('\n').at(-1)).not.toContain('base64:');
});
