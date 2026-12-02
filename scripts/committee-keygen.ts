// The sealing committee's key ceremony (Feldman DKG, src/shielded/committee.ts). Each member runs it on their own
// machine; nobody, the operator included, ever holds the whole key or another member's share. Three rounds, with only
// public files passed between members. They hold nothing secret, but they MUST be authentic: whoever relays them (a
// chat, a shared folder, the operator) could swap in its own transport key and receive that member's share. So before
// dealing, the members read the roster fingerprint (the hash of every transport key) aloud to each other on a call, and
// `deal` refuses to run without it:
//
//   1. bun scripts/committee-keygen.ts init <member> --threshold 2 --members 1,2,3
//        → keeps a transport key in the member's own state folder; prints transport-<member>.json (public) to share
//   2. bun scripts/committee-keygen.ts roster transport-1.json transport-2.json transport-3.json
//        → prints the roster fingerprint: every member reads it aloud and checks it matches the others' and that their
//          own transport key is the one in it (`roster` prints each member's key)
//      bun scripts/committee-keygen.ts deal <member> transport-1.json transport-2.json transport-3.json --roster <fingerprint>
//        → writes dealing-<member>.json (public): commitments to a random polynomial, and one share for each member
//          sealed to that member's transport key (only they can open it), bound to the roster and signed by the dealer
//   3. bun scripts/committee-keygen.ts finish <member> transport-1.json transport-2.json transport-3.json dealing-1.json dealing-2.json dealing-3.json --roster <fingerprint>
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
  roster: string; // the roster fingerprint the dealer checked
  threshold: number;
  members: number[];
  commitments: string[];
  sealedShares: Record<number, string>; // f(j) sealed to member j's transport key
  sig: string; // the dealer's transport key signs all of the above, so a relay cannot swap in its own dealing
}

const dealingDigest = (d: Omit<SealedDealing, "sig">) =>
  sha256(toUtf8Bytes(JSON.stringify([d.from, d.roster, d.threshold, d.members, d.commitments, d.sealedShares])));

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

/** The roster: exactly one transport key per member, and its fingerprint. Refuses duplicates and strangers. */
export function roster(state: Pick<MemberState, "members">, transports: Transport[]) {
  const byMember = new Map<number, string>();
  for (const t of transports) {
    if (!state.members.includes(t.member) || byMember.has(t.member)) throw new Error(`roster: transport ${t.member} is a duplicate or not a member`);
    if (!/^0x0[23][0-9a-fA-F]{64}$/.test(t.transport)) throw new Error(`roster: transport ${t.member} is not a public key`);
    byMember.set(t.member, t.transport.toLowerCase());
  }
  if (state.members.some((j) => !byMember.has(j))) throw new Error("roster: a transport key per member is needed");
  const sorted = [...byMember.entries()].sort((a, b) => a[0] - b[0]);
  return { byMember, fingerprint: sha256(toUtf8Bytes(JSON.stringify(sorted))) };
}

/** Round 2: this member's dealing, each share sealed to its receiver's transport key. `checked` is the roster
 * fingerprint the members compared aloud; the dealing is refused when the transport files give another one. */
export async function dealSealed(state: MemberState, transports: Transport[], checked: string): Promise<SealedDealing> {
  const { byMember, fingerprint } = roster(state, transports);
  if (fingerprint !== checked) throw new Error("deal: these transport keys are not the roster the members checked: stop, a file was changed");
  const mine = new SigningKey(state.transportKey).compressedPublicKey.toLowerCase();
  if (byMember.get(state.member) !== mine) throw new Error("deal: this member's transport key in the roster is not its own: stop");
  const d = deal(state.member, state.threshold, state.members);
  const sealedShares: Record<number, string> = {};
  for (const j of state.members) sealedShares[j] = await seal(byMember.get(j)!, d.shares[j]!);
  const body = { from: state.member, roster: fingerprint, threshold: state.threshold, members: state.members, commitments: d.commitments, sealedShares };
  return { ...body, sig: new SigningKey(state.transportKey).sign(dealingDigest(body)).serialized };
}

/** Round 3: open this member's shares, check them, and derive its key share and the committee. */
export async function finish(state: MemberState, transports: Transport[], dealings: SealedDealing[], checked: string): Promise<{ keyShare: string; committee: Committee; fingerprint: string }> {
  const { byMember, fingerprint: rosterFp } = roster(state, transports);
  if (rosterFp !== checked) throw new Error("finish: these transport keys are not the roster the members checked: stop, a file was changed");
  const froms = dealings.map((d) => d.from).sort((a, b) => a - b);
  if (JSON.stringify(froms) !== JSON.stringify([...state.members].sort((a, b) => a - b))) throw new Error("finish: one dealing from every member");
  const opened: Dealing[] = [];
  for (const d of dealings) {
    if (d.threshold !== state.threshold || JSON.stringify(d.members) !== JSON.stringify(state.members)) throw new Error(`finish: dealing ${d.from} is for another committee`);
    if (d.roster !== checked) throw new Error(`finish: dealing ${d.from} was made for another roster: stop`);
    const { sig, ...body } = d;
    let signer = "";
    try {
      signer = SigningKey.computePublicKey(SigningKey.recoverPublicKey(dealingDigest(body), sig), true).toLowerCase();
    } catch {}
    if (signer !== byMember.get(d.from)) throw new Error(`finish: dealing ${d.from} is not signed by member ${d.from}'s transport key: stop`);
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
  return { keyShare, committee, fingerprint: sha256(toUtf8Bytes(JSON.stringify({ committee, roster: checked }))) };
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
  } else if (cmd === "roster") {
    const transports = [memberArg!, ...files].map((f) => JSON.parse(readFileSync(f, "utf8")) as Transport);
    const members = transports.map((t) => t.member);
    const { byMember, fingerprint } = roster({ members }, transports);
    for (const [m, k] of byMember) console.log(`member ${m}: ${k}`);
    console.log(`Roster fingerprint: ${fingerprint}`);
    console.log("Read it aloud with the other members, and check your own transport key above, before dealing.");
  } else if (cmd === "deal") {
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as MemberState;
    const transports = files.map((f) => JSON.parse(readFileSync(f, "utf8")) as Transport);
    const checked = flag("roster");
    if (!checked) throw new Error("deal: pass --roster <fingerprint> after comparing it aloud with the other members");
    write(`dealing-${member}.json`, JSON.stringify(await dealSealed(state, transports, checked), null, 2), false);
    console.log(`Share dealing-${member}.json with the other members. Its shares are sealed: only each receiver opens theirs.`);
  } else if (cmd === "finish") {
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as MemberState;
    const parsed = files.map((f) => JSON.parse(readFileSync(f, "utf8")));
    const transports = parsed.filter((x) => "transport" in x) as Transport[];
    const dealings = parsed.filter((x) => "sealedShares" in x) as SealedDealing[];
    const checked = flag("roster");
    if (!checked) throw new Error("finish: pass the same --roster <fingerprint> as for deal");
    const { keyShare, committee, fingerprint } = await finish(state, transports, dealings, checked);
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
