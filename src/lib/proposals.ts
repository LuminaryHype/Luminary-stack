// Advisory LUMI votes: the open questions, shown on /vote and checked by /api/votes. A vote's weight is the wallet's LUMI
// at `snapshotBlock` on Elysium, so tokens moved after it cannot vote twice. Results are advice to the team; the Safe
// and its 48-hour timelock still make every change. Add a proposal here (with a fresh snapshot block) to open it.
export interface Proposal {
  id: string;
  title: string;
  question: string;
  options: string[];
  snapshotBlock: number; // Elysium block whose LUMI balances weigh the votes
  opens: string; // ISO time
  closes: string; // ISO time
}

export const PROPOSALS: Proposal[] = [
  {
    id: "next-perk-1",
    title: "The next LUMI holder perk",
    question: "Which LUMI utility should the team build next?",
    options: ["Private proof of holding", "Fee rebates, claimed privately", "RFQ desk priority", "Holder data feed for bots"],
    snapshotBlock: 14808210,
    opens: "2026-12-01T20:06:00Z",
    closes: "2026-12-15T00:00:00Z",
  },
  {
    id: "fourth-call-1",
    title: "A fourth daily call",
    question: "Should every market add a fourth daily call at 12:00 UTC?",
    options: ["Yes, add 12:00 UTC", "No, keep three calls"],
    snapshotBlock: 14808210,
    opens: "2026-12-01T20:06:00Z",
    closes: "2026-12-15T00:00:00Z",
  },
];

/** The text a wallet signs to vote (personal_sign). The server rebuilds it from the fields, so only this exact text counts. */
export const voteMessage = (v: { proposal: string; choice: string; wallet: string; issued: string }) =>
  `Luminary advisory vote\nProposal: ${v.proposal}\nChoice: ${v.choice}\nWallet: ${v.wallet}\nIssued: ${v.issued}\n\nSigning costs nothing and sends no transaction.`;

export const isOpen = (p: Proposal, now = Date.now()) => now >= Date.parse(p.opens) && now < Date.parse(p.closes);
