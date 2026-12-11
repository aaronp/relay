import { expect, test } from 'bun:test';
import { parseAddress, validName } from './policy';

test('validName', () => {
  for (const ok of ['example', 'a', 'kids-school_2']) expect(validName(ok)).toBe(true);
  for (const bad of ['', 'Ex', 'a.b', '-a', 'x'.repeat(65)]) expect(validName(bad)).toBe(false);
});

test('parseAddress', () => {
  expect(parseAddress('example.foo')).toEqual({ group: 'example', topic: 'foo' });
  expect(parseAddress('example')).toBeNull();
  expect(parseAddress('a.b.c')).toBeNull();
});
