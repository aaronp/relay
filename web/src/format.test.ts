import { expect, test } from 'bun:test';
import { displayPayload, formatBytes, permsLabel } from './format';

test('displayPayload', () => {
  expect(displayPayload(new TextEncoder().encode('héllo'))).toBe('héllo');
  expect(displayPayload(new TextEncoder().encode('a\nb'))).toBe('a\\x0ab');
  expect(displayPayload(new Uint8Array([0xff, 0x00, 0x10]))).toBe('hex:ff0010');
});

test('formatBytes', () => {
  expect(formatBytes(512)).toBe('512 B');
  expect(formatBytes(38912)).toBe('38 KB');
  expect(formatBytes(1572864)).toBe('1.5 MB');
});
test('permsLabel', () => {
  expect(permsLabel({})).toBe('url');
  expect(permsLabel({ read: ['0xa', '0xb', '0xc'], write: ['0xa', '0xb'] })).toBe('fixed (r:3 w:2)');
  expect(permsLabel({ write: ['*'] })).toBe('fixed (r:url w:*)');
});
