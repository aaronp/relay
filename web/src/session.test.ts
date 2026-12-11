import { beforeEach, expect, test } from 'bun:test';

const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
};
const { loadKey, saveKey } = await import('./session');
beforeEach(() => store.clear());

test('loadKey generates once and then returns the same key', () => {
  const k = loadKey();
  expect(k).toMatch(/^0x[0-9a-f]{64}$/);
  expect(loadKey()).toBe(k);
});

test('saveKey rejects malformed keys', () => {
  expect(() => saveKey('nope')).toThrow('invalid key');
  expect(() => saveKey('0x' + 'a'.repeat(63))).toThrow('invalid key');
  const k = '0x' + 'b'.repeat(64);
  saveKey(k);
  expect(loadKey()).toBe(k);
  saveKey('c'.repeat(64));
  expect(loadKey()).toBe('c'.repeat(64));
});

test('saveKey rejects a curve-invalid key', () => {
  expect(() => saveKey('0x' + '0'.repeat(64))).toThrow('invalid key');
  expect(() => saveKey('0x' + 'f'.repeat(64))).toThrow('invalid key');
});
