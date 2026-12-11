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
