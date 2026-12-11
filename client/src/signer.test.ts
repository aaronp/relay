import { expect, test } from 'bun:test';
import { generatePrivateKey, loginText, privateKeySigner } from './signer';

const KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const SIG = '0xb91467e570a6466aa9e9876cbcd013baba02900b8979d43fe208a4a4f339f5fd6007e74cd82e037b800186422fc2da167c747ef045e5d18a5f5d4300f8e1a0291c';

test('privateKeySigner address', () => expect(privateKeySigner(KEY).address).toBe('0x2c7536e3605d9c16a7a3d7b1898e529396a65c23'));
test('signMessage matches a standard personal_sign', async () => expect(await privateKeySigner(KEY).signMessage('Some data')).toBe(SIG));
test('loginText', () =>
  expect(loginText({ host: '127.0.0.1:3025', db: 'relay', identity: 'ab12' })).toBe('relay login\nhost: 127.0.0.1:3025\ndb: relay\nidentity: ab12'));
test('generatePrivateKey', () => expect(generatePrivateKey()).toMatch(/^0x[0-9a-f]{64}$/));
