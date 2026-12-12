import { expect, test } from 'bun:test';
import { fillUrl, listAllows, loginText, normalizeAddress, parseKeyList, recoverAddress, sharedPostText } from './keys';

// web3.js docs vector: key 0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318
const ADDR = '0x2c7536e3605d9c16a7a3d7b1898e529396a65c23';
const SIG = '0xb91467e570a6466aa9e9876cbcd013baba02900b8979d43fe208a4a4f339f5fd6007e74cd82e037b800186422fc2da167c747ef045e5d18a5f5d4300f8e1a0291c';
test('loginText', () =>
  expect(loginText({ host: '127.0.0.1:3025', db: 'relay', identity: 'ab12' })).toBe('relay login\nhost: 127.0.0.1:3025\ndb: relay\nidentity: ab12'));
test('recoverAddress matches a standard personal_sign', () => expect(recoverAddress('Some data', SIG)).toBe(ADDR));
test('recoverAddress accepts v 0/1/27/28 and any hex case', () => {
  const rs = SIG.slice(2, 130);
  expect(recoverAddress('Some data', rs + '01')).toBe(ADDR); // v=1 == 28
  expect(recoverAddress('Some data', ('0x' + rs + '1c').toUpperCase().replace('0X', '0x'))).toBe(ADDR);
});
test('recoverAddress rejects junk', () => {
  for (const s of ['', '0x1234', SIG.slice(0, -2) + '05']) expect(() => recoverAddress('Some data', s)).toThrow('bad signature');
  expect(recoverAddress('other text', SIG)).not.toBe(ADDR);
});
test('fillUrl encodes topic and action', () =>
  expect(fillUrl('https://x.dev/p/{topic}/{action}', 'g.t', 'read')).toBe('https://x.dev/p/g.t/read'));
test('parseKeyList lowercases and rejects non-200 / non-arrays', () => {
  expect(parseKeyList(200, '["0xAbC", "*", " 0xdef "]')).toEqual(['0xabc', '*', '0xdef']);
  for (const [s, b] of [[404, '["0xabc"]'], [200, 'nope'], [200, '{"a":1}'], [200, '[1,2]']] as const)
    expect(parseKeyList(s, b)).toEqual([]);
});
test('listAllows', () => {
  expect(listAllows(['*'], undefined)).toBe(true);
  expect(listAllows(['0xabc'], '0xabc')).toBe(true);
  expect(listAllows(['0xabc'], undefined)).toBe(false);
  expect(listAllows([], '0xabc')).toBe(false);
});

test('normalizeAddress', () => {
  const a = '0x' + 'aB'.repeat(20);
  expect(normalizeAddress(` ${a} `)).toBe(a.toLowerCase());
  expect(normalizeAddress('bob')).toBeNull();
  expect(normalizeAddress('0x123')).toBeNull();
});
test('sharedPostText matches the client', async () => {
  expect(sharedPostText('0xab', 'cd')).toBe('relay shared post\ntopic: 0xab\npayload: cd');
  expect(sharedPostText('0xab', 'cd')).toBe((await import('../../client/src/shared')).sharedPostText('0xab', 'cd'));
});
