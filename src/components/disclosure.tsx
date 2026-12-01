// Disclosure: an account owner shares read-only access with an auditor (DisclosureRegistry), and downloads a statement;
// an auditor creates a key and opens the grants sealed to it, rebuilding each account from public pool data. A grant
// carries viewing material only (never the spending secret), so an auditor can read but never spend. Everything runs
// in the browser; the auditor's private key never leaves it.
import { Wallet, formatUnits, getAddress, isAddress, keccak256 } from "ethers";
import { useState } from "react";
import { toast } from "sonner";
import { useTranslation } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { addressUrl, txUrl } from "@/lib/luminary-config";
import type { Market, PoolConfig, ShieldedAccount } from "@/shielded/client";
import { open } from "@/shielded/crypto";
import { type Grant, type PoolEvent, loadPool, rebuild } from "@/shielded/ledger";
import { ETH, ETH_UNIT, ready } from "@/shielded/protocol";

type Row = Record<string, string | number | null>;

/** A CSV cell that a spreadsheet will not run as a formula (=, +, -, @ and control characters get a leading quote). */
export const csvCell = (v: unknown) => {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
};

function downloadCsv(rows: Row[], name: string) {
  const keys = Object.keys(rows[0] ?? {});
  const csv = [keys.join(","), ...rows.map((r) => keys.map((k) => csvCell(r[k])).join(","))].join("\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `luminary-${name}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

/** One account as an auditor sees it. */
interface Audited {
  wallet: string;
  grantedAt: number;
  balances: { symbol: string; amount: string }[];
  rows: Row[];
}

export function Disclosure({
  account,
  activity,
  run,
  busy,
}: {
  account: ShieldedAccount | null;
  activity: { type: string; detail: string; symbol: string; amount: string | null; block: number; tx: string; feeEth: string | null; priceUsd: string | null }[];
  run: (work: (progress: (s: string) => void) => Promise<unknown>, done: string) => Promise<boolean>;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const [auditorPub, setAuditorPub] = useState("");
  const [understood, setUnderstood] = useState(false);
  const [newKey, setNewKey] = useState<{ pub: string; priv: string } | null>(null);
  const [auditorPriv, setAuditorPriv] = useState("");
  const [audited, setAudited] = useState<Audited[] | null>(null);
  const [opening, setOpening] = useState(false);

  const statement = () => {
    if (!activity.length) return void toast.info(t("There is no data to export yet."));
    downloadCsv(
      activity.map((a) => ({ block: a.block, type: a.type, asset: a.symbol, amount: a.amount, price_usd: a.priceUsd, relayer_fee_hype: a.feeEth, detail: a.detail, tx: a.tx })),
      "statement",
    );
    toast.success(t("Your export is ready."));
  };

  const grant = async () => {
    if (!account) return;
    const ok = await run((progress) => account.disclose(auditorPub, progress), "Shared. The auditor can now read this account, but never spend from it.");
    if (ok) {
      setAuditorPub("");
      setUnderstood(false);
    }
  };

  const createKey = () => {
    const w = Wallet.createRandom();
    setNewKey({ pub: w.signingKey.compressedPublicKey, priv: w.privateKey });
  };

  const openGrants = async () => {
    setOpening(true);
    setAudited(null);
    try {
      let signer: Wallet;
      try {
        signer = new Wallet(auditorPriv.trim());
      } catch {
        throw new Error("That is not an auditor private key (0x followed by 64 hex characters).");
      }
      const target = keccak256(signer.signingKey.compressedPublicKey);
      await ready();
      const data = await loadPool<PoolConfig>("");
      const res = (await (await fetch(`/api/pool/events?names=Disclosed&after=0`)).json()) as { ok: boolean; data: { events: PoolEvent[] } };
      const grants = (res.data?.events ?? []).filter((e) => String(e.args["auditor"]).toLowerCase() === target.toLowerCase());
      const market = (asset: bigint): Market | undefined => data.config.markets.find((m) => BigInt(m.token) === asset);
      const unit = (asset: bigint) => (asset === ETH ? ETH_UNIT : BigInt(String(market(asset)?.unit ?? 1)));
      const symbol = (asset: bigint) => (asset === ETH ? "HYPE" : (market(asset)?.symbol ?? "?"));
      const fmt = (asset: bigint, v: bigint) => formatUnits(v, asset === ETH ? 18 : (market(asset)?.decimals ?? 18));
      // the newest grant per wallet (a wallet may disclose to the same auditor again)
      const latest = new Map<string, PoolEvent>();
      for (const e of grants) latest.set(String(e.args["from"]).toLowerCase(), e);
      const out: Audited[] = [];
      let skipped = 0;
      for (const e of latest.values()) {
        // anyone can publish a grant to a public auditor key: a malformed one is skipped, never fatal for the rest
        let g: Grant, seen: Awaited<ReturnType<typeof rebuild>>;
        const from = String(e.args["from"]);
        try {
          const text = await open(signer.privateKey, String(e.args["grant"]));
          if (!text) throw new Error("unreadable");
          g = JSON.parse(text) as Grant;
          // a grant only counts for the wallet that published it: one claiming another wallet is dropped
          if (!isAddress(g.wallet) || !isAddress(from) || getAddress(g.wallet) !== getAddress(from)) throw new Error("wrong wallet");
          if (!/^\d+$/.test(String(g.owner)) || !/^\d+$/.test(String(g.blindKey)) || !/^0x[0-9a-fA-F]{64}$/.test(String(g.viewPriv))) throw new Error("malformed");
          seen = await rebuild({ owner: BigInt(g.owner), viewPriv: g.viewPriv, blindKey: BigInt(g.blindKey) }, g.wallet, data.leaves, data.events, unit);
        } catch {
          skipped++;
          continue;
        }
        const totals = new Map<bigint, bigint>();
        for (const n of seen.notes) if (!n.spent && n.amount > 0n) totals.set(n.asset, (totals.get(n.asset) ?? 0n) + n.amount);
        out.push({
          wallet: getAddress(from),
          grantedAt: e.block,
          balances: [...totals].map(([asset, v]) => ({ symbol: symbol(asset), amount: fmt(asset, v) })),
          rows: [...seen.activity].reverse().map((a) => ({
            wallet: getAddress(from),
            block: a.block,
            type: a.type,
            asset: symbol(a.asset),
            amount: a.amount === null ? null : fmt(a.asset, a.amount),
            price_usd: a.priceUsd === undefined ? null : formatUnits(a.priceUsd, 6),
            detail: a.detail,
            tx: a.tx,
          })),
        });
      }
      setAudited(out);
      if (skipped) toast.warning(t("Some shared grants could not be read and were skipped."));
      if (!out.length && !skipped) toast.info(t("No grants have been shared with this key yet."));
    } catch (e) {
      toast.error(t(String((e as Error)?.message ?? e)));
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="disclosure">
      <section className="panel">
        <div className="panel-title"><h2>{t("Share with an auditor")}</h2><span className="small-label">{t("READ-ONLY")}</span></div>
        <div className="disclosure-body">
          <p>{t("Give an accountant or auditor read-only access to this account: every note, order and fill, past and future. They can never spend.")}</p>
          <label className="modal-label">{t("Auditor's public key")}<Input value={auditorPub} onChange={(e) => setAuditorPub(e.target.value.trim())} placeholder="0x02… / 0x03…" aria-label={t("Auditor's public key")} /></label>
          <label className="disclosure-check">
            <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
            <span>{t("I understand this cannot be taken back: once the auditor has read it, they can keep following this account.")}</span>
          </label>
          <Button disabled={!account || busy || !understood || !/^0x0[23][0-9a-fA-F]{64}$/.test(auditorPub)} onClick={() => void grant()}>{t("Share read-only access")}</Button>
          <p className="footnote">{t("The access is sealed to the auditor's key and published on chain; only that key can open it. Your wallet sends the transaction.")}</p>
        </div>
      </section>

      <section className="panel">
        <div className="panel-title"><h2>{t("Statement")}</h2><span className="small-label">{t("CSV")}</span></div>
        <div className="disclosure-body">
          <p>{t("Every deposit, order, fill, refund, transfer and withdrawal of this account, rebuilt in your browser from public pool data.")}</p>
          <Button variant="outline" disabled={!account} onClick={statement}>{t("Download statement")}</Button>
        </div>
      </section>

      <section className="panel">
        <div className="panel-title"><h2>{t("For auditors")}</h2><span className="small-label">{t("NO WALLET NEEDED")}</span></div>
        <div className="disclosure-body">
          <p>{t("Create an auditor key, send its public key to the account owner, and open what they share with you here.")}</p>
          <Button variant="outline" onClick={createKey}>{t("Create an auditor key")}</Button>
          {newKey && (
            <div className="disclosure-key">
              <p><strong>{t("Public key (send this):")}</strong> <code>{newKey.pub}</code></p>
              <p><strong>{t("Private key (keep this safe, it opens the grants):")}</strong> <code>{newKey.priv}</code></p>
              <p className="footnote">{t("Generated in your browser and not stored anywhere. Save the private key now; without it the grants cannot be opened.")}</p>
            </div>
          )}
          <label className="modal-label">{t("Auditor private key")}<Input type="password" value={auditorPriv} onChange={(e) => setAuditorPriv(e.target.value)} placeholder="0x…" aria-label={t("Auditor private key")} /></label>
          <Button disabled={opening || !auditorPriv.trim()} onClick={() => void openGrants()}>{opening ? t("Opening…") : t("Open shared accounts")}</Button>
          <p className="footnote">{t("The key is used only in this page to open the grants; it is never sent anywhere.")}</p>
          {audited?.map((a) => (
            <div key={a.wallet} className="disclosure-account">
              <h3>
                <a href={addressUrl(a.wallet)} target="_blank" rel="noreferrer">{a.wallet}</a> <small>{t("shared at block ")}{a.grantedAt.toLocaleString("en")}</small>
              </h3>
              <p>{a.balances.length ? a.balances.map((b) => `${b.amount} ${b.symbol}`).join(" · ") : t("No balance in the pool.")}</p>
              {a.rows.length > 0 && (
                <Table>
                  <TableHeader><TableRow><TableHead>{t("Block")}</TableHead><TableHead>{t("Type")}</TableHead><TableHead>{t("Amount")}</TableHead><TableHead>{t("Transaction")}</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {a.rows.slice(0, 20).map((r, i) => (
                      <TableRow key={`${r.tx}:${i}`}>
                        <TableCell>{r.block}</TableCell>
                        <TableCell>{t(String(r.type))}</TableCell>
                        <TableCell>{r.amount ?? "—"} {r.asset}</TableCell>
                        <TableCell><a className="small-link" href={txUrl(String(r.tx))} target="_blank" rel="noreferrer">{String(r.tx).slice(0, 10)}…</a></TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
              <Button variant="outline" disabled={!a.rows.length} onClick={() => downloadCsv(a.rows, `audit-${a.wallet.slice(0, 8)}`)}>{t("Download this account's statement")}</Button>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
