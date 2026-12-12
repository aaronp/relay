import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';

export type Signer = { address: string; signMessage(text: string): Promise<string> };

/** The text a client signs to prove a key. host and db bind it to one relay, so a hostile server can't replay it. */
export const loginText = ({ host, db, identity }: { host: string; db: string; identity: string }): string =>
  `relay login\nhost: ${host}\ndb: ${db}\nidentity: ${identity}`;

export const generatePrivateKey = (): string => '0x' + bytesToHex(secp256k1.utils.randomPrivateKey());

const enc = new TextEncoder();

/** EIP-191 personal_sign signer for a secp256k1 key. */
export function privateKeySigner(privateKeyHex: string): Signer {
  const key = hexToBytes(privateKeyHex.replace(/^0x/i, ''));
  const address = '0x' + bytesToHex(keccak_256(secp256k1.getPublicKey(key, false).slice(1)).slice(-20));
  return {
    address,
    async signMessage(text) {
      const body = enc.encode(text);
      const msg = new Uint8Array([...enc.encode(`\x19Ethereum Signed Message:\n${body.length}`), ...body]);
      const sig = secp256k1.sign(keccak_256(msg), key);
      return '0x' + sig.toCompactHex() + (27 + sig.recovery).toString(16);
    },
  };
}

/** EIP-191 personal_sign recovery; returns a lowercased 0x address, throws 'bad signature'. Mirrors module/src/keys.ts. */
export function recoverAddress(text: string, signatureHex: string): string {
  try {
    const hex = signatureHex.trim().replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]{130}$/.test(hex)) throw 0;
    const v = parseInt(hex.slice(128), 16);
    if (v !== 0 && v !== 1 && v !== 27 && v !== 28) throw 0;
    const sig = secp256k1.Signature.fromCompact(hex.slice(0, 128)).addRecoveryBit(v % 27 === 0 ? 0 : 1);
    const body = enc.encode(text);
    const msg = new Uint8Array([...enc.encode(`\x19Ethereum Signed Message:\n${body.length}`), ...body]);
    return '0x' + bytesToHex(keccak_256(sig.recoverPublicKey(keccak_256(msg)).toRawBytes(false).slice(1)).slice(-20));
  } catch {
    throw new Error('bad signature');
  }
}
