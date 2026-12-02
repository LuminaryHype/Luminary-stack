// The key orders are sealed to, published in this repository (src/lib/committee.json) and built into the app. Until the
// threshold committee is on it is the operator's key (1 of 1); once the members have run the key ceremony
// (scripts/committee-keygen.ts) it is the committee's group key, which no single party holds. The browser seals to this
// key and refuses to seal at all when the server serves a different one, so a server cannot quietly swap in a key it
// holds. /verify shows the comparison to anyone.
import published from "./committee.json";
import type { Committee } from "@/shielded/committee";

export const PUBLISHED = published as { operatorKey: string; committee: Committee | null; heldBy?: "team" | "members" };

/** True only when the committee's shares are held by members other than the team: only then can nobody read orders early. */
export const independent = () => Boolean(PUBLISHED.committee) && PUBLISHED.heldBy !== "team";

/** The key orders are sealed to. */
export const sealingKey = () => PUBLISHED.committee?.groupKey ?? PUBLISHED.operatorKey;

/** What the order ticket says about it. */
export const sealingLabel = () => {
  const c = PUBLISHED.committee;
  if (!c) return "Sealed to the operator key (1 of 1)";
  const label = `Sealed to the committee (${c.threshold} of ${c.members.length})`;
  return independent() ? label : `${label}, all shares held by the team`;
};

/** Throws unless `served` (the key the server sends) is the published key. */
export function assertSealingKey(served: string) {
  if (served.toLowerCase() !== sealingKey().toLowerCase()) {
    throw new Error("The sealing key the server sent is not the published one, so this order was not sealed. See /verify.");
  }
}
