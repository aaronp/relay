import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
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
  expect(atob(json.payload)).toBe('hello world');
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
