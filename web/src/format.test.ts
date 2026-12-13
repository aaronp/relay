import { expect, test } from 'bun:test';
import { displayBody, displayPayload, formatBytes, permsLabel } from './format';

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

test('displayBody', () => {
  const b = (s: string) => new TextEncoder().encode(s);
  expect(displayBody({ bytes: b('hi'), contentType: 'text/plain' })).toBe('hi');
  expect(displayBody({ bytes: b('{}'), contentType: 'application/json' })).toBe('{}');
  expect(displayBody({ bytes: b('hi') })).toBe('hi');
  expect(displayBody({ bytes: new Uint8Array([0xff, 1]), contentType: 'image/png' })).toBe('image/png, 2 bytes');
  expect(displayBody({ bytes: new Uint8Array([0xff]) })).toBe('unknown type, 1 bytes');
});
