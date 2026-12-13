import { expect, test } from 'bun:test';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { envelopeDigest, isFrame, openEnvelope, sealEnvelope } from './envelope';
import { privateKeySigner, recoverAddress } from './signer';

const enc = new TextEncoder();
const utf8 = (s: string) => enc.encode(s);
const signer = privateKeySigner('0x' + '11'.repeat(32));
const sentAt = 1700000000000;
// pinned: never change
const PINNED = '00726c7901015a7b227075626c69634b6579223a22307831396537653337366537633231336237653765376534366363373061356464303836646166663261222c2273656e744174223a313730303030303030303030302c22636f6e74656e7454797065223a22746578742f706c61696e3b20636861727365743d7574662d38222c22646967657374223a2230303061386263323164646533656263613761656539656532636430313432323063383539613130333866653038386437343766353930656539333661646437222c227369676e6174757265223a22307865326666623030623533353230613565613964666663376561346437313838303864363061333964373134393530643361313465363366656464363931306365323635386236316666656536356162356266356431616434373331323562333431386666616530613364303038626433313437356466333266343735633832383163227d6869';

// Rebuilds a frame with an edited header, keeping the body.
function rebuild(frame: Uint8Array, edit: (h: Record<string, unknown>) => unknown, version = 1): Uint8Array {
  const len = (frame[5] << 8) | frame[6];
  const header = enc.encode(JSON.stringify(edit(JSON.parse(new TextDecoder().decode(frame.slice(7, 7 + len))))));
  return new Uint8Array([0x00, 0x72, 0x6c, 0x79, version, header.length >> 8, header.length & 0xff, ...header, ...frame.slice(7 + len)]);
}
const rawHeader = (header: Uint8Array) => new Uint8Array([0x00, 0x72, 0x6c, 0x79, 1, header.length >> 8, header.length & 0xff, ...header]);

test('round trip', async () => {
  const cases: [Uint8Array, string | undefined][] = [
    [utf8('héllo 👋'), 'text/plain; charset=utf-8'],
    [Uint8Array.from({ length: 256 }, (_, i) => i), 'application/octet-stream'],
    [new Uint8Array(), 'application/x-empty'],
    [utf8('no type'), undefined],
  ];
  for (const [body, contentType] of cases) {
    const got = openEnvelope('g.t', await sealEnvelope('g.t', signer, body, { contentType, sentAt }));
    expect(got?.body).toEqual(body);
    expect(got?.contentType).toBe(contentType);
    expect(got?.publicKey).toBe(signer.address.toLowerCase());
    expect(got?.sentAt).toBe(sentAt);
  }
});

test('pinned vector', async () => {
  const frame = await sealEnvelope('g.t', signer, utf8('hi'), { contentType: 'text/plain; charset=utf-8', sentAt });
  expect(bytesToHex(frame)).toBe(PINNED);
});

test('the signature covers the labelled digest text', async () => {
  const opened = openEnvelope('g.t', await sealEnvelope('g.t', signer, utf8('hi'), { sentAt }))!;
  expect(recoverAddress(`relay envelope v1\ndigest: ${opened.digest}`, opened.signature)).toBe(signer.address.toLowerCase());
});

test('the digest matches the spec formula', () => {
  expect(envelopeDigest('g.t', 1, undefined, utf8('x'))).toBe(bytesToHex(sha256(new Uint8Array([...utf8('relay envelope v1\ng.t\n1\n\n'), ...utf8('x')]))));
});

test('tampering returns null', async () => {
  const frame = await sealEnvelope('g.t', signer, utf8('hello'), { contentType: 'text/plain', sentAt });
  expect(openEnvelope('g.t', frame)).not.toBeNull();
  const flipped = frame.slice();
  flipped[flipped.length - 1] ^= 1;
  expect(openEnvelope('g.t', flipped)).toBeNull();
  expect(openEnvelope('g.t', rebuild(frame, h => ({ ...h, contentType: 'text/html' })))).toBeNull();
  expect(openEnvelope('g.t', rebuild(frame, h => ({ ...h, sentAt: sentAt + 1 })))).toBeNull();
  expect(openEnvelope('g.u', frame)).toBeNull();
  const other = privateKeySigner('0x' + '22'.repeat(32));
  const forged = await sealEnvelope('g.t', other, utf8('hello'), { contentType: 'text/plain', sentAt });
  expect(openEnvelope('g.t', rebuild(forged, h => ({ ...h, publicKey: signer.address })))).toBeNull();
  expect(openEnvelope('g.t', rebuild(frame, h => h, 2))).toBeNull();
  expect(openEnvelope('g.t', rawHeader(utf8('not json')))).toBeNull();
  expect(openEnvelope('g.t', rebuild(frame, h => ({ ...h, sentAt: String(sentAt) })))).toBeNull();
  const short = frame.slice();
  short[5] = 0xff;
  short[6] = 0xff;
  expect(openEnvelope('g.t', short)).toBeNull();
});

test('unknown header fields are ignored', async () => {
  const frame = await sealEnvelope('g.t', signer, utf8('hello'), { sentAt });
  expect(openEnvelope('g.t', rebuild(frame, h => ({ ...h, x: 1 })))?.body).toEqual(utf8('hello'));
});

test('isFrame', async () => {
  expect(isFrame(utf8('hello'))).toBe(false);
  expect(isFrame(utf8('{"a":1}'))).toBe(false);
  expect(isFrame(await sealEnvelope('g.t', signer, utf8('hello')))).toBe(true);
});

test('oversized header', async () => {
  await expect(sealEnvelope('g.t', signer, new Uint8Array(), { contentType: 'x'.repeat(70000) })).rejects.toThrow('envelope header too large');
});

test('contentType cannot absorb the body (reframe attack)', async () => {
  const frame = await sealEnvelope('g.t', signer, utf8('hello\nworld'), { contentType: 'text/plain', sentAt });
  const len = (frame[5] << 8) | frame[6];
  const moved = rebuild(frame.slice(0, 7 + len), h => ({ ...h, contentType: 'text/plain\nhello' }));
  expect(openEnvelope('g.t', new Uint8Array([...moved, ...utf8('world')]))).toBeNull();
});

test('empty or control-char contentType and unsafe sentAt do not open', async () => {
  // Sealed with no contentType, so '' still matches the digest: only the empty-type rule rejects it.
  const untyped = await sealEnvelope('g.t', signer, utf8('hello'), { sentAt });
  expect(openEnvelope('g.t', untyped)).not.toBeNull();
  expect(openEnvelope('g.t', rebuild(untyped, h => ({ ...h, contentType: '' })))).toBeNull();
  // A lone surrogate encodes to U+FFFD, so it would match a frame sealed with U+FFFD: rejected.
  const fffd = await sealEnvelope('g.t', signer, utf8('hello'), { contentType: '\ufffd', sentAt });
  expect(openEnvelope('g.t', fffd)).not.toBeNull();
  expect(openEnvelope('g.t', rebuild(fffd, h => ({ ...h, contentType: '\ud800' })))).toBeNull();
  const frame = await sealEnvelope('g.t', signer, utf8('hello'), { contentType: 'text/plain', sentAt });
  expect(openEnvelope('g.t', rebuild(frame, h => ({ ...h, contentType: 'text/\tplain' })))).toBeNull();
  expect(openEnvelope('g.t', rebuild(frame, h => ({ ...h, sentAt: 1e21 })))).toBeNull();
});

test('seal rejects bad contentType and sentAt', async () => {
  await expect(sealEnvelope('g.t', signer, utf8('x'), { contentType: 'a\nb' })).rejects.toThrow('invalid contentType');
  await expect(sealEnvelope('g.t', signer, utf8('x'), { contentType: '' })).rejects.toThrow('invalid contentType');
  await expect(sealEnvelope('g.t', signer, utf8('x'), { sentAt: 1.5 })).rejects.toThrow('invalid sentAt');
});
