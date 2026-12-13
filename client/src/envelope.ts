import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { recoverAddress, type Signer } from './signer';

export type Opened = { publicKey: string; sentAt: number; contentType?: string; digest: string; signature: string; body: Uint8Array };

const MAGIC = [0x00, 0x72, 0x6c, 0x79]; // "\0rly"
const enc = new TextEncoder();

/** contentType is joined into the digest with \n, so no control chars (the body/type boundary could move) and no lone surrogates (they encode as U+FFFD). */
const validType = (t: unknown) => t === undefined || (typeof t === 'string' && t !== '' && !/[\u0000-\u001f\u007f]|\p{Cs}/u.test(t));

/** The text a sender signs: labelled like the login and room texts so a wallet user can tell what it is. */
const signedText = (digest: string) => `relay envelope v1\ndigest: ${digest}`;

export const isFrame = (bytes: Uint8Array): boolean => MAGIC.every((b, i) => bytes[i] === b);

export const envelopeDigest = (topic: string, sentAt: number, contentType: string | undefined, body: Uint8Array): string =>
  bytesToHex(sha256(new Uint8Array([...enc.encode(`relay envelope v1\n${topic}\n${sentAt}\n${contentType ?? ''}\n`), ...body])));

export async function sealEnvelope(topic: string, signer: Signer, body: Uint8Array,
  opts: { contentType?: string; sentAt?: number } = {}): Promise<Uint8Array> {
  const { contentType, sentAt = Date.now() } = opts;
  if (!validType(contentType)) throw new Error('invalid contentType');
  if (!Number.isSafeInteger(sentAt)) throw new Error('invalid sentAt');
  const digest = envelopeDigest(topic, sentAt, contentType, body);
  const header = enc.encode(JSON.stringify({ publicKey: signer.address.toLowerCase(), sentAt, contentType, digest, signature: await signer.signMessage(signedText(digest)) }));
  if (header.length > 0xffff) throw new Error('envelope header too large');
  return new Uint8Array([...MAGIC, 1, header.length >> 8, header.length & 0xff, ...header, ...body]);
}

/** Parses and verifies a frame bound to `topic`; null (never throws) when anything is wrong. */
export function openEnvelope(topic: string, frame: Uint8Array): Opened | null {
  try {
    if (!isFrame(frame) || frame[4] !== 1 || frame.length < 7) return null;
    const end = 7 + ((frame[5] << 8) | frame[6]);
    if (end > frame.length) return null;
    const h = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame.subarray(7, end)));
    const { publicKey, sentAt, contentType, digest, signature } = h ?? {};
    if (typeof publicKey !== 'string' || typeof digest !== 'string' || typeof signature !== 'string' || !Number.isSafeInteger(sentAt)
      || !validType(contentType)) return null;
    const body = frame.slice(end);
    if (digest !== envelopeDigest(topic, sentAt, contentType, body)) return null;
    const signer = recoverAddress(signedText(digest), signature);
    return signer === publicKey.toLowerCase() ? { publicKey: signer, sentAt, contentType, digest, signature, body } : null;
  } catch {
    return null;
  }
}
