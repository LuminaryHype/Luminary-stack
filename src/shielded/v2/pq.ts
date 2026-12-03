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
// Payments to a post-quantum address (pqAddress below) are sealed with sealPQ too.
// Not covered: zero-knowledge proofs and wallet signatures still rest on elliptic curves.
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { SigningKey, concat, decodeBase58, encodeBase58, getBytes, hexlify, keccak256, randomBytes, toBeHex, toUtf8Bytes, toUtf8String } from "ethers";
import { open, parseShieldedAddress } from "../crypto";
import { FIELD } from "../protocol";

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

// A post-quantum shielded address: the classical address's owner key and viewing key, plus a 32-byte fingerprint
// (keccak256) of the account's ML-KEM key, so a payment to it can be sealed post-quantum. The 1,184-byte key itself would
// make an address about 1,700 characters long (and its QR code unreadable), so it is fetched by its fingerprint from a
// directory (/api/v2/pqkey) and checked against it: the directory can withhold a key, never swap one.
// Same "lm" prefix; the length tells the formats apart. Classical addresses (crypto.ts) still parse here.
const PQ_ADDRESS_BODY = 32 + 33 + 32;
const addrChecksum = (body: string) => keccak256(body).slice(0, 10); // as crypto.ts

/** The fingerprint an address carries for an ML-KEM public key. */
export const pqFingerprint = (pqPub: string) => keccak256(pqPub);

/** This account's post-quantum address. */
export function pqAddress(keys: { owner: bigint; viewPub: string }, pqPub: string): string {
  const body = concat([toBeHex(keys.owner, 32), keys.viewPub, pqFingerprint(pqPub)]);
  return "lm" + encodeBase58(concat([body, addrChecksum(body)]));
}

/** The keys in a shielded address, post-quantum (with `pqHash`) or classical; null when it is not one. */
export function parseAnyAddress(text: string): { owner: bigint; viewPub: string; pqHash?: string } | null {
  const classical = parseShieldedAddress(text);
  if (classical) return classical;
  const t = String(text ?? "").trim();
  if (!t.startsWith("lm")) return null;
  try {
    const b = getBytes(toBeHex(decodeBase58(t.slice(2)), PQ_ADDRESS_BODY + 4));
    const body = hexlify(b.slice(0, PQ_ADDRESS_BODY));
    if (addrChecksum(body) !== hexlify(b.slice(PQ_ADDRESS_BODY))) return null;
    const owner = BigInt(hexlify(b.slice(0, 32)));
    const viewPub = hexlify(b.slice(32, 65));
    if (owner === 0n || owner >= FIELD) return null;
    SigningKey.computePublicKey(viewPub, true); // throws unless it is a point on the curve
    return { owner, viewPub, pqHash: hexlify(b.slice(65, 97)) };
  } catch {
    return null;
  }
}

/** An ML-KEM-768 public key that matches `pqHash` and is well formed (FIPS 203's modulus check), else null. */
export function checkPqKey(pqPub: unknown, pqHash?: string): string | null {
  try {
    if (typeof pqPub !== "string" || !/^0x[0-9a-fA-F]{2368}$/.test(pqPub)) return null;
    if (pqHash && pqFingerprint(pqPub) !== pqHash.toLowerCase()) return null;
    ml_kem768.encapsulate(getBytes(pqPub)); // throws on a key outside the modulus
    return pqPub.toLowerCase();
  } catch {
    return null;
  }
}
