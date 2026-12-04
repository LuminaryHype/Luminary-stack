// Post-quantum encrypted backup of a V2 account: every note's opening (kind, asset, amount, blinding, label, its
// commitment and leaf), the account's resting orders, the chain and pool, sealed with V2's hybrid post-quantum seal
// (pq.ts sealPQ: ECIES and ML-KEM-768 together) to the account's own keys, which come back from the same wallet
// signature. Safe to keep anywhere; opened only by that account. Opening it shows the balances and checks every note
// against the chain (still in the pool? spent since?), with no Luminary server involved.
// The account's sealing keys are public (they are in its address), so anyone could seal a file to it: a backup also
// carries a MAC keyed by the account's spending secret, and every note is re-derived from its opening with the account's
// own key, so a forged file, or a forged note in one, is refused before anything is shown or asked of the chain.
import { concat, keccak256, toUtf8Bytes } from "ethers";
import { openAny, sealPQ } from "./pq";
import { noteV2 } from "./notes";

const MAX_NOTES = 5000;
const DIGITS = /^[0-9]{1,78}$/;
const mac = (secret: bigint, json: string) =>
  keccak256(
    concat([
      toUtf8Bytes("luminary:v2-backup:mac:"),
      toUtf8Bytes(secret.toString()),
      toUtf8Bytes(json),
    ]),
  );

export const BACKUP_HEADER = "LUMINARY-V2-BACKUP v1";

export interface BackupNote {
  kind: string;
  asset: string;
  amount: string;
  blinding: string;
  label: string;
  commitment: string;
  index: number;
}

export interface Backup {
  v: 1;
  chainId: number;
  pool: string;
  address: string;
  at: string; // ISO time of the backup
  notes: BackupNote[];
  orders: unknown[]; // the account's resting orders as it saw them
}

/** What a backup needs from an account (V2LiveAccount gives all of it). */
export interface BackupSource {
  keys: { viewPub: string; viewPriv: string; secret: bigint; owner: bigint };
  pq: { publicKey: string; secretKey: Uint8Array };
  address: string;
  notes: {
    kind: bigint;
    asset: bigint;
    amount: bigint;
    blinding: bigint;
    label: bigint;
    commitment: bigint;
    index: number;
    spent: boolean;
  }[];
  orders?: unknown[];
}

const big = (_: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

/** The backup file's text: a header line, then the sealed JSON. Unspent notes only (spent ones are history, not value). */
export async function makeBackup(a: BackupSource, chainId: number, pool: string): Promise<string> {
  const b: Backup = {
    v: 1,
    chainId,
    pool,
    address: a.address,
    at: new Date().toISOString(),
    notes: a.notes
      .filter((n) => !n.spent && n.amount > 0n)
      .map((n) => ({
        kind: n.kind.toString(),
        asset: n.asset.toString(),
        amount: n.amount.toString(),
        blinding: n.blinding.toString(),
        label: n.label.toString(),
        commitment: n.commitment.toString(),
        index: n.index,
      })),
    orders: JSON.parse(JSON.stringify(a.orders ?? [], big)) as unknown[],
  };
  const json = JSON.stringify(b);
  const sealed = await sealPQ(
    a.keys.viewPub,
    a.pq.publicKey,
    JSON.stringify({ b: json, mac: mac(a.keys.secret, json) }),
  );
  return `${BACKUP_HEADER}\n${sealed}\n`;
}

/** Opens a backup file's text with the account's keys; throws when it is not a backup or not this account's. */
export async function openBackup(
  a: Pick<BackupSource, "keys" | "pq">,
  text: string,
): Promise<Backup> {
  const [header, sealed] = text.trim().split(/\r?\n/);
  if (header !== BACKUP_HEADER || !sealed || !/^0x[0-9a-f]+$/i.test(sealed))
    throw new Error("this is not a Luminary V2 backup file");
  const plain = await openAny(sealed, { viewPriv: a.keys.viewPriv, pqSecret: a.pq.secretKey });
  if (!plain)
    throw new Error("this backup belongs to another account: unlock with the wallet that made it");
  let b: Backup;
  try {
    const outer = JSON.parse(plain) as { b: string; mac: string };
    if (typeof outer.b !== "string" || outer.mac !== mac(a.keys.secret, outer.b))
      throw new Error("mac");
    b = JSON.parse(outer.b) as Backup;
  } catch {
    throw new Error("this file was not made by this account: it is refused");
  }
  if (b.v !== 1 || !Array.isArray(b.notes) || b.notes.length > MAX_NOTES)
    throw new Error("this backup's format is not one this page knows");
  // only notes that are this account's, re-derived from their openings, each leaf once
  const seen = new Set<number>();
  b.notes = b.notes.filter((n) => {
    if (!Number.isSafeInteger(n?.index) || n.index < 0 || seen.has(n.index)) return false;
    if (
      ![n.kind, n.asset, n.amount, n.blinding, n.label, n.commitment].every(
        (x) => typeof x === "string" && DIGITS.test(x),
      )
    )
      return false;
    const c = noteV2(
      BigInt(n.kind),
      BigInt(n.asset),
      BigInt(n.amount),
      0n,
      a.keys.owner,
      BigInt(n.blinding),
      BigInt(n.label),
    );
    if (c !== BigInt(n.commitment)) return false;
    seen.add(n.index);
    return true;
  });
  return b;
}

/** Checks a backup's notes against what the chain says now: each note in the pool's tree (`leaves`), and spent or not. */
export function checkBackup(b: Backup, leaves: bigint[], spent: (n: BackupNote) => boolean) {
  let found = 0;
  let spentSince = 0;
  const missing: BackupNote[] = [];
  const unspent: Record<string, bigint> = {};
  for (const n of b.notes) {
    if (leaves[n.index] !== BigInt(n.commitment)) {
      missing.push(n);
      continue;
    }
    found++;
    if (spent(n)) {
      spentSince++;
      continue;
    }
    const k = `${n.kind}:${n.asset}`;
    unspent[k] = (unspent[k] ?? 0n) + BigInt(n.amount);
  }
  return { found, spentSince, missing, unspent };
}
