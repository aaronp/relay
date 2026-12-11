import { afterAll, beforeAll, expect, test } from 'bun:test';
import { setup } from './harness';

let env: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { env = await setup(); });
afterAll(() => env?.teardown());

const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, Bun.sleep(ms).then(() => { throw new Error(`still pending after ${ms}ms`); })]);

test('calls after the connection is gone reject instead of hanging', async () => {
  const { client: c } = await env.user();
  c.close();
  await expect(within(c.send('g.x', new Uint8Array(1)), 2000)).rejects.toThrow('connection closed');
  await expect(within(c.listTopics('g'), 2000)).rejects.toThrow('connection closed');
  expect(await c.closed).toBe('closed');
});
