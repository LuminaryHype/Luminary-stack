// The sealing committee's key ceremony (Feldman DKG, src/shielded/committee.ts). Each member runs it on their own
// machine; nobody, the operator included, ever holds the whole key or another member's share. Three rounds, with only
// public files passed between members (a shared folder or chat is fine: nothing in them is secret):
//
//   1. bun scripts/committee-keygen.ts init <member> --threshold 2 --members 1,2,3
//        → keeps a transport key in the member's own state folder; prints transport-<member>.json (public) to share
//   2. bun scripts/committee-keygen.ts deal <member> transport-1.json transport-2.json transport-3.json
//        → writes dealing-<member>.json (public): commitments to a random polynomial, and one share for each member
//          sealed to that member's transport key (only they can open it)
//   3. bun scripts/committee-keygen.ts finish <member> dealing-1.json dealing-2.json dealing-3.json
//        → opens the shares sealed to this member, checks each against its dealer's commitments, saves this member's
//          key share in the state folder (never printed) and prints committee.json and its fingerprint. Every member
//          must print the same fingerprint; then committee.json goes into src/lib/committee.json ("committee") and the
//          member runs scripts/committee-member.ts with KEY_SHARE from key-share-<member>.txt.
//
// State folder: ~/.luminary-committee (or --dir). It holds the transport key and the key share: keep it on this machine,
// back it up offline, never paste it anywhere.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SigningKey, Wallet, sha256, toUtf8Bytes } from "ethers";
import { type Committee, type Dealing, committeeOf, deal, keyShareOf, verifyShare } from "../src/shielded/committee";
import { open, seal } from "../src/shielded/crypto";

export interface MemberState {
  member: number;
  threshold: number;
  members: number[];
  transportKey: string; // private: opens the shares sealed to this member
}
export interface Transport {
  member: number;
  transport: string; // compressed public key
}
export interface SealedDealing {
  from: number;
  threshold: number;
  members: number[];
  commitments: string[];
  sealedShares: Record<number, string>; // f(j) sealed to member j's transport key
}

const write = (file: string, data: string, secret: boolean) => {
  writeFileSync(file, data, { mode: secret ? 0o600 : 0o644 });
  if (secret) chmodSync(file, 0o600);
};

/** Round 1: a fresh transport key for `member`; returns the private state and the public transport file. */
export function init(member: number, threshold: number, members: number[]): { state: MemberState; transport: Transport } {
  if (!members.includes(member) || threshold < 1 || threshold > members.length || new Set(members).size !== members.length) {
    throw new Error("init: member must be one of the members, 1 ≤ threshold ≤ members");
  }
  const w = Wallet.createRandom();
  return {
    state: { member, threshold, members, transportKey: w.privateKey },
    transport: { member, transport: new SigningKey(w.privateKey).compressedPublicKey },
  };
}

/** Round 2: this member's dealing, each share sealed to its receiver's transport key. */
export async function dealSealed(state: MemberState, transports: Transport[]): Promise<SealedDealing> {
  const byMember = new Map(transports.map((t) => [t.member, t.transport]));
  if (state.members.some((j) => !byMember.has(j))) throw new Error("deal: a transport key per member is needed");
  const d = deal(state.member, state.threshold, state.members);
  const sealedShares: Record<number, string> = {};
  for (const j of state.members) sealedShares[j] = await seal(byMember.get(j)!, d.shares[j]!);
  return { from: state.member, threshold: state.threshold, members: state.members, commitments: d.commitments, sealedShares };
}

/** Round 3: open this member's shares, check them, and derive its key share and the committee. */
export async function finish(state: MemberState, dealings: SealedDealing[]): Promise<{ keyShare: string; committee: Committee; fingerprint: string }> {
  const froms = dealings.map((d) => d.from).sort((a, b) => a - b);
  if (JSON.stringify(froms) !== JSON.stringify([...state.members].sort((a, b) => a - b))) throw new Error("finish: one dealing from every member");
  const opened: Dealing[] = [];
  for (const d of dealings) {
    if (d.threshold !== state.threshold || JSON.stringify(d.members) !== JSON.stringify(state.members)) throw new Error(`finish: dealing ${d.from} is for another committee`);
    const share = await open(state.transportKey, d.sealedShares[state.member] ?? "0x");
    if (!share) throw new Error(`finish: the share from member ${d.from} does not open with this transport key`);
    const dealing: Dealing = { from: d.from, commitments: d.commitments, shares: { [state.member]: share } };
    if (!verifyShare(dealing, state.member)) throw new Error(`finish: member ${d.from}'s share does not match its commitments: tell the others, start over`);
    opened.push(dealing);
  }
  const committee = committeeOf(state.threshold, state.members, opened);
  const keyShare = keyShareOf(state.member, opened);
  // this member's share must be the one the committee's public shares say
  if (new SigningKey(keyShare).compressedPublicKey.toLowerCase() !== committee.publicShares[state.member]!.toLowerCase()) throw new Error("finish: key share mismatch");
  return { keyShare, committee, fingerprint: sha256(toUtf8Bytes(JSON.stringify(committee))) };
}

// --- command line ------------------------------------------------------------

async function main() {
  const [cmd, memberArg, ...rest] = process.argv.slice(2);
  const flag = (name: string) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const files = rest.filter((a, i) => !a.startsWith("--") && !(i > 0 && rest[i - 1]!.startsWith("--")));
  const dir = flag("dir") ?? join(homedir(), ".luminary-committee");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const member = Number(memberArg);
  const stateFile = join(dir, `member-${member}.json`);
  if (cmd === "init") {
    if (existsSync(stateFile)) throw new Error(`${stateFile} exists: this member already started a ceremony`);
    const threshold = Number(flag("threshold") ?? 2);
    const members = (flag("members") ?? "1,2,3").split(",").map(Number);
    const { state, transport } = init(member, threshold, members);
    write(stateFile, JSON.stringify(state), true);
    write(`transport-${member}.json`, JSON.stringify(transport, null, 2), false);
    console.log(`Share transport-${member}.json with the other members. Your state stays in ${stateFile}.`);
  } else if (cmd === "deal") {
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as MemberState;
    const transports = files.map((f) => JSON.parse(readFileSync(f, "utf8")) as Transport);
    write(`dealing-${member}.json`, JSON.stringify(await dealSealed(state, transports), null, 2), false);
    console.log(`Share dealing-${member}.json with the other members. Its shares are sealed: only each receiver opens theirs.`);
  } else if (cmd === "finish") {
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as MemberState;
    const dealings = files.map((f) => JSON.parse(readFileSync(f, "utf8")) as SealedDealing);
    const { keyShare, committee, fingerprint } = await finish(state, dealings);
    write(join(dir, `key-share-${member}.txt`), keyShare + "\n", true);
    write("committee.json", JSON.stringify(committee, null, 2) + "\n", false);
    console.log(`committee.json written. Fingerprint: ${fingerprint}`);
    console.log("Every member must see the same fingerprint before it is published.");
    console.log(`Your key share is in ${join(dir, `key-share-${member}.txt`)}: run scripts/committee-member.ts with it.`);
  } else {
    console.log("usage: committee-keygen.ts init|deal|finish <member> … (see the comment at the top of this file)");
    process.exit(1);
  }
}

if (import.meta.main) await main();
