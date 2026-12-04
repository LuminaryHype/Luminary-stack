// Post-quantum encrypted backup of a V2 account: every note's opening (kind, asset, amount, blinding, label, its
// commitment and leaf), the account's resting orders, the chain and pool, sealed with V2's hybrid post-quantum seal
// (pq.ts sealPQ: ECIES and ML-KEM-768 together) to the account's own keys, which come back from the same wallet
// signature. Safe to keep anywhere; opened only by that account. Opening it shows the balances and checks every note
// against the chain (still in the pool? spent since?), with no Luminary server involved.
import { openAny, sealPQ } from "./pq";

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
  keys: { viewPub: string; viewPriv: string };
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
  return `${BACKUP_HEADER}\n${await sealPQ(a.keys.viewPub, a.pq.publicKey, JSON.stringify(b))}\n`;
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
  const b = JSON.parse(plain) as Backup;
  if (b.v !== 1 || !Array.isArray(b.notes))
    throw new Error("this backup's format is not one this page knows");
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
