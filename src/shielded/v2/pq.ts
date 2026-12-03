// Post-quantum sealing for V2. A sealed payload stored on chain today could be decrypted by a future quantum computer
// that breaks secp256k1 ("harvest now, decrypt later"), so V2 seals what matters with keys a quantum computer does not
// break:
//   sealPQ: hybrid, an ECIES secp256k1 exchange AND an ML-KEM-768 (NIST FIPS 203) encapsulation feed one AES-256-GCM
//           key, so reading it needs both secrets. Sealed orders (to the operator and to their owner) use it.
//   sealSym: AES-256-GCM under a random 32-byte key carried inside such a hybrid payload; a settlement seals each order's
//           fill and refund with that order's key (about 60 bytes over the plaintext instead of ML-KEM's 1,088 per note).
//   openAny: opens either, or the classical format (crypto.ts) for payloads sealed before this.
// Formats: 0x51 ‖ ephemeral key (33 B) ‖ ML-KEM ciphertext (1088 B) ‖ iv (12 B) ‖ ciphertext, and 0x53 ‖ iv ‖ ciphertext.
// The classical format starts with 0x02 or 0x03 (a compressed key), so the first byte tells them apart.
// Not covered: zero-knowledge proofs and wallet signatures still rest on elliptic curves.
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { SigningKey, concat, getBytes, hexlify, keccak256, randomBytes, toUtf8Bytes, toUtf8String } from "ethers";
import { open } from "../crypto";

const PQ_TAG = 0x51;
const SYM_TAG = 0x53;
const KEM_CT = 1088;
const PAD = 512; // as crypto.ts: a ciphertext's length says nothing about what it holds

const buf = (b: Uint8Array) => new Uint8Array(b);
const padded = (plain: string) => {
  const bytes = toUtf8Bytes(plain);
  const out = new Uint8Array(Math.ceil((bytes.length + 1) / PAD) * PAD).fill(0x20);
  out.set(bytes);
  return out;
};
const aes = (material: string, usage: KeyUsage) => globalThis.crypto.subtle.importKey("raw", buf(getBytes(keccak256(material))), "AES-GCM", false, [usage]);
const encrypt = async (material: string, plain: string) => {
  const iv = buf(randomBytes(12));
  return { iv, ct: new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aes(material, "encrypt"), padded(plain))) };
};
const decrypt = async (material: string, iv: Uint8Array, ct: Uint8Array) =>
  toUtf8String(new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv: buf(iv) }, await aes(material, "decrypt"), buf(ct)))).trimEnd();

/** An account's (or the operator's) ML-KEM-768 keys, derived from its viewing key: the same wallet signature gives them back. */
export function pqKeys(viewPriv: string): { publicKey: string; secretKey: Uint8Array } {
  const seed = concat([keccak256(concat([toUtf8Bytes("luminary:pq-seal:0"), viewPriv])), keccak256(concat([toUtf8Bytes("luminary:pq-seal:1"), viewPriv]))]);
  const k = ml_kem768.keygen(getBytes(seed));
  return { publicKey: hexlify(k.publicKey), secretKey: k.secretKey };
}

const hybrid = (ecdh: string, kem: Uint8Array, eph: string, kemCt: Uint8Array) => concat([toUtf8Bytes("luminary:pq-seal:v1"), ecdh, kem, eph, kemCt]);

/** Seals `plain` to a viewing key and its ML-KEM key together: opening it needs both secrets. */
export async function sealPQ(toPub: string, toPqPub: string, plain: string): Promise<string> {
  const eph = new SigningKey(hexlify(randomBytes(32)));
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(getBytes(toPqPub));
  const { iv, ct } = await encrypt(hybrid(eph.computeSharedSecret(toPub), sharedSecret, eph.compressedPublicKey, cipherText), plain);
  return hexlify(concat([new Uint8Array([PQ_TAG]), eph.compressedPublicKey, cipherText, iv, ct]));
}

/** Seals `plain` under a shared 32-byte key (AES-256-GCM). */
export async function sealSym(key32: string, plain: string): Promise<string> {
  const { iv, ct } = await encrypt(concat([toUtf8Bytes("luminary:sym-seal:v1"), key32]), plain);
  return hexlify(concat([new Uint8Array([SYM_TAG]), iv, ct]));
}

/** A fresh 32-byte key for an order's results. */
export const resultKey = () => hexlify(randomBytes(32));

/** Opens a payload made by sealPQ, sealSym (with `key32`) or crypto.ts's classical seal; null when it is not for these keys. */
export async function openAny(sealed: string, keys: { viewPriv: string; pqSecret?: Uint8Array; key32?: string }): Promise<string | null> {
  try {
    const b = getBytes(sealed);
    if (b[0] === SYM_TAG) {
      if (!keys.key32) return null;
      return await decrypt(concat([toUtf8Bytes("luminary:sym-seal:v1"), keys.key32]), b.slice(1, 13), b.slice(13));
    }
    if (b[0] === PQ_TAG) {
      if (!keys.pqSecret) return null;
      const eph = hexlify(b.slice(1, 34));
      const kemCt = b.slice(34, 34 + KEM_CT);
      const body = b.slice(34 + KEM_CT);
      return await decrypt(hybrid(new SigningKey(keys.viewPriv).computeSharedSecret(eph), ml_kem768.decapsulate(kemCt, keys.pqSecret), eph, kemCt), body.slice(0, 12), body.slice(12));
    }
    return await open(keys.viewPriv, sealed);
  } catch {
    return null;
  }
}
