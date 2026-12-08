// The V2 app's account: a real V2 account read only from the chain. Unlock with one wallet signature (V1's message: the
// same private identity across V1 and V2); deposit, send privately to a shielded address, withdraw; place sealed spot
// orders in each market's collecting call and cancel them; fills appear once the keeper (scripts/keeper-v2.ts) settles
// the call. Every proof is made in this browser.
//   net "elysium": the live V2 spot pool on Elysium (contracts/deployments/99901-v2.json) with the browser wallet; the
//   account syncs from the server's log index and proves its deposit in the screening gate's association set.
//   net "local": the local anvil deployment with anvil's dev accounts (dev server only).
import type { CompiledCircuit } from "@noir-lang/noir_js";
import { BrowserProvider, Contract, HDNodeWallet, Interface, JsonRpcProvider, Mnemonic, formatUnits, parseUnits } from "ethers";
import { AlertTriangle, ArrowDownToLine, ArrowLeftRight, ArrowUpFromLine, Copy, Download, DoorOpen, Info, KeyRound, ListOrdered, Loader2, LockKeyhole, QrCode, RefreshCw, Send, Share2, ShieldCheck, Upload, Wallet } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CHAIN_HEX, CONFIG } from "@/lib/luminary-config";
import { injectedWallet } from "@/lib/luminary-client";
import { KEY_MESSAGE, keysFromSignature } from "@/shielded/crypto";
import { MEMO_MAX, type PayLink, parsePayLink, payLink } from "@/shielded/v2/paylink";
import { type Input as ProofInput, prove } from "@/shielded/prove";
import { hex, nullifier, ready } from "@/shielded/protocol";
import { type Backup, checkBackup, makeBackup, openBackup } from "@/shielded/v2/backup";
import { type LiveOrder, V2LiveAccount } from "@/shielded/v2/account";
import { proverThreads } from "@/shielded/v2/theater";

export type Net = "elysium" | "local";
const deployments = import.meta.glob<Record<string, string>>("../../contracts/deployments/{31337,99901}-v2*.json", { eager: true, import: "default" });
// the four circuits a browser proves, copied from circuits_v2/target (source map emptied: it names the build machine's
// folders); refresh them whenever those circuits are recompiled
const circuits = import.meta.glob("../shielded/v2/circuits/*.json");
export const NETS = {
  elysium: (() => {
    const d = deployments["../../contracts/deployments/99901-v2.json"];
    return d && { chainId: 99901, rpc: CONFIG.rpcUrl, pool: d.PoolV2!, registry: d.MarketRegistry!, usdc: d.usdc!, operator: d.operatorViewPub, operatorPq: d.operatorPqPub, markets: [1, 2, 3, 4] };
  })(),
  local: (() => {
    const d = deployments["../../contracts/deployments/31337-v2.json"];
    const op = deployments["../../contracts/deployments/31337-v2-operator.json"];
    return d && { chainId: 31337, rpc: "http://127.0.0.1:8545", pool: d.PoolV2H!, registry: d.MarketRegistry!, usdc: d.usdc!, operator: op?.viewPub, operatorPq: op?.pqPub, markets: [1] };
  })(),
};
const ANVIL = "test test test test test test test test test test test junk"; // anvil's public dev mnemonic: local chain only
const POOL = new Interface([
  "function callCount() view returns (uint256)",
  "function calls(uint256) view returns (tuple(uint32 market, uint64 callTime, uint64 pinnedAt, uint64 refUsd, uint64 quoteUsd, uint16 bandBps, uint16 feeBps, uint16 live, uint16 maxOrders, bool settled, bool voided, address asset, address quote))",
  "function tokenAllowed(address) view returns (bool)",
]);
const REGISTRY = new Interface(["function market(uint32) view returns (tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed))"]);
const ERC20 = new Interface(["function symbol() view returns (string)", "function decimals() view returns (uint8)"]);
// the V2 calls the relayer sends (server/luminary/v2/relay.ts): their selectors
const RELAYED = new Set(
  new Interface([
    "function transact(tuple(bytes32 root, bytes32 aspRoot, bytes32[2] nullifiers, bytes32[2] outputs, uint8 kind, address asset, uint256 released, uint256 fee, address to, address relayer),bytes,bytes)",
    "function placeOrder(uint256,tuple(bytes32 root, bytes32 nullifier, bytes32 feeNullifier, bytes32 change, bytes32 feeChange, bytes32 commitment, address relayer, uint256 fee, bytes32 aspRoot),bytes,bytes)",
    "function reclaim(uint256,uint256,bytes32,bytes32,bytes)",
  ]).fragments.map((f) => (f as unknown as { selector: string }).selector),
);

interface Token {
  address: string;
  id: bigint;
  symbol: string;
  decimals: number;
}
interface Market {
  id: number;
  asset: Token;
  unit: bigint;
  listed: boolean;
  orderCap: bigint;
}
type Call = { id: number; market: number; callTime: number };

const show = (v: bigint, decimals: number) => Number(formatUnits(v, decimals)).toLocaleString("en", { maximumFractionDigits: 6 });
const micro = (s: string) => BigInt(Math.round(Number(s) * 1e6));

export async function proveIn(circuit: string, inputs: Record<string, unknown>) {
  const load = circuits[`../shielded/v2/circuits/${circuit}.json`];
  if (!load) throw new Error(`${circuit} is not available here`);
  const c = ((await load()) as { default: CompiledCircuit }).default;
  return (await prove(c, inputs as Record<string, ProofInput>, proverThreads())).proof;
}

export function LiveAccount({ net = "local" }: { net?: Net }) {
  const N = NETS[net];
  const [who, setWho] = useState(1);
  const [acct, setAcct] = useState<V2LiveAccount | null>(null);
  const [usdc, setUsdc] = useState<Token | null>(null);
  const [markets, setMarkets] = useState<Market[]>([]);
  const [open, setOpen] = useState(false);
  const [calls, setCalls] = useState<Call[]>([]);
  const [now, setNow] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, setTick] = useState(0);
  // a payment link (/v2#send=lm…, a request adds &amount=&memo=) offers its address and amount; nothing is filled in
  // until the user confirms it, with the full address shown
  // read after the first render: the server renders without the hash, so reading it during render would not match
  const [paidTo, setPaidTo] = useState<PayLink | null>(null);
  useEffect(() => setPaidTo(parsePayLink(window.location.hash)), []);
  const [tab, setTab] = useState("deposit");
  const [sharing, setSharing] = useState(false);
  const [backingUp, setBackingUp] = useState(false);
  // send through the Luminary relayer (default): the wallet appears on chain only for deposits
  const [relay, setRelay] = useState(true);
  const relayOn = useRef(true);
  relayOn.current = relay;
  const [allOrders, setAllOrders] = useState(false);
  const [form, setForm] = useState({ dep: "", depToken: "", to: "", sendAmt: "", sendToken: "", wdAmt: "", wdToken: "", market: "4", qty: "0.5", limit: "", buy: "buy" });

  const run = async (label: string, f: () => Promise<unknown>) => {
    setBusy(label);
    setError(null);
    try {
      await f();
      if (acct) await acct.sync();
      setTick((t) => t + 1);
    } catch (e) {
      setError((e as Error).message.split("\n")[0]!.slice(0, 240));
    } finally {
      setBusy(null);
    }
  };

  const refresh = useCallback(async () => {
    if (!N) return;
    const rpc = new JsonRpcProvider(N.rpc, undefined, { staticNetwork: true });
    const pool = new Contract(N.pool, POOL, rpc);
    const t = (await rpc.getBlock("latest"))!.timestamp;
    const count = Number(await pool.getFunction("callCount")());
    const collecting: Call[] = [];
    for (let id = Math.max(0, count - 12); id < count; id++) {
      const c = await pool.getFunction("calls")(id);
      if (c.pinnedAt === 0n && !c.voided && Number(c.callTime) > t) collecting.push({ id, market: Number(c.market), callTime: Number(c.callTime) });
    }
    setNow(t);
    setCalls(collecting);
    if (acct) {
      await acct.sync();
      setTick((x) => x + 1);
    }
  }, [acct, N]);

  useEffect(() => {
    if (!acct) return;
    void refresh().catch(() => {});
    const t = setInterval(() => void refresh().catch(() => {}), 15_000);
    return () => clearInterval(t);
  }, [acct, refresh]);

  if (!N) return <p className="muted">No V2 deployment for this network.</p>;

  const unlock = () =>
    run("Unlocking: one signature, then reading the pool", async () => {
      await ready();
      const rpc = new JsonRpcProvider(N.rpc, undefined, { staticNetwork: true });
      let wallet: string;
      let sign: (m: string) => Promise<string>;
      let send: (to: string, data: string, value?: bigint) => Promise<string>;
      if (net === "local") {
        const w = HDNodeWallet.fromMnemonic(Mnemonic.fromPhrase(ANVIL), `m/44'/60'/0'/0/${who}`).connect(rpc);
        wallet = w.address;
        sign = (m) => w.signMessage(m);
        send = async (to, data, value = 0n) => {
          const r = await (await w.sendTransaction({ to, data, value })).wait();
          if (r?.status !== 1) throw new Error("reverted");
          return r.hash;
        };
      } else {
        const eth = injectedWallet();
        if (!eth) throw new Error("No wallet found in this browser: install or open one (MetaMask, Rabby…)");
        await eth.request({ method: "eth_requestAccounts" });
        const switchChain = async () => {
          try {
            await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: CHAIN_HEX }] });
          } catch (e) {
            const code = (e as { code?: number; data?: { originalError?: { code?: number } } }).code ?? (e as { data?: { originalError?: { code?: number } } }).data?.originalError?.code;
            if (code !== 4902) throw e;
            await eth.request({
              method: "wallet_addEthereumChain",
              params: [{ chainId: CHAIN_HEX, chainName: CONFIG.chainName, nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: [CONFIG.rpcUrl], blockExplorerUrls: [CONFIG.explorer] }],
            });
          }
        };
        await switchChain();
        const signer = await new BrowserProvider(eth as never).getSigner();
        wallet = await signer.getAddress();
        sign = (m) => signer.signMessage(m);
        const fromWallet = async (to: string, data: string, value = 0n) => {
          await switchChain();
          const r = await (await signer.sendTransaction({ to, data, value })).wait();
          if (r?.status !== 1) throw new Error("The transaction failed on chain.");
          return r.hash;
        };
        // transfers, withdrawals, orders and reclaims go through the Luminary relayer (it pays the gas, so this wallet
        // does not appear); deposits and token approvals come from the wallet, as their tokens do
        send = async (to, data, value = 0n) => {
          if (!relayOn.current || value !== 0n || to.toLowerCase() !== N.pool.toLowerCase() || !RELAYED.has(data.slice(0, 10))) return fromWallet(to, data, value);
          const r = (await (await fetch("/api/v2/relay", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ data }) })).json()) as {
            ok: boolean;
            data?: { tx: string };
            error?: string;
          };
          if (!r.ok || !r.data) throw new Error(`${r.error ?? "the relayer did not answer"} (you can switch the relayer off and send from your wallet)`);
          return r.data.tx;
        };
      }
      const token = async (address: string): Promise<Token> => ({
        address,
        id: BigInt(address),
        symbol: ERC20.decodeFunctionResult("symbol", await rpc.call({ to: address, data: ERC20.encodeFunctionData("symbol") }))[0] as string,
        decimals: Number(ERC20.decodeFunctionResult("decimals", await rpc.call({ to: address, data: ERC20.encodeFunctionData("decimals") }))[0]),
      });
      const registry = new Contract(N.registry, REGISTRY, rpc);
      const ms: Market[] = [];
      for (const id of N.markets) {
        const m = await registry.getFunction("market")(id);
        ms.push({ id, asset: await token(m.asset), unit: BigInt(m.unit), listed: Boolean(m.listed), orderCap: BigInt(m.orderCap) });
      }
      const q = await token(N.usdc);
      const allowed = Boolean(await new Contract(N.pool, POOL, rpc).getFunction("tokenAllowed")(N.usdc));
      setUsdc(q);
      setMarkets(ms);
      setOpen(allowed && ms.some((m) => m.listed));
      const first = ms.find((m) => m.id === 4 && m.listed) ?? ms.find((m) => m.listed) ?? ms[0]!; // WHYPE where it trades
      setForm((f) => ({ ...f, depToken: q.address, sendToken: q.address, wdToken: q.address, market: String(first.id) }));
      const a = new V2LiveAccount(keysFromSignature(await sign(KEY_MESSAGE)), wallet, {
        rpcUrl: N.rpc,
        chainId: N.chainId,
        pool: N.pool,
        send,
        prove: proveIn,
        operatorViewPub: N.operator ?? "",
        operatorPqPub: N.operatorPq, // with it, orders are sealed post-quantum
        pqKey: async (h: string) => ((await (await fetch(`/api/v2/pqkey?h=${h}`)).json()) as { data?: { pub: string | null } }).data?.pub ?? null,
        ...(net === "elysium"
          ? {
              feed: async (after: number) => ((await (await fetch(`/api/v2/logs?after=${after}`)).json()) as { data: { logs: { id: number; topics: string[]; data: string }[] } }).data.logs,
              association: async () => ((await (await fetch("/api/v2/association")).json()) as { data: { association: { root: string; labels: string[] } | null } }).data.association,
            }
          : {}),
      });
      // publish this account's ML-KEM key, so payments to its post-quantum address can be sealed to it (a public key)
      void fetch("/api/v2/pqkey", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pub: a.pq.publicKey }) }).catch(() => undefined);
      setAcct(await a.sync());
    });

  const note = (text: string, tone: "info" | "error" = "info") => (
    <p className={`ticket-note${tone === "error" ? " v2-error" : ""}`}>
      {tone === "error" ? <AlertTriangle size={13} /> : <Info size={13} />} {text}
    </p>
  );
  const progress = busy && (
    <p className="ticket-note">
      <Loader2 size={13} className="animate-spin" /> {busy}…
    </p>
  );

  if (!acct || !usdc) {
    return (
      <div className="v2-app">
        <section className="panel v2-unlock">
          <div className="panel-title">
            <div>
              <KeyRound size={17} />
              <h2>Your V2 account</h2>
            </div>
            <span className="tiny-label">PRIVATE</span>
          </div>
          <div className="v2-funds">
            {net === "local" && (
              <label className="modal-label">
                Dev wallet
                <Pick value={String(who)} onChange={(v) => setWho(Number(v))} label="Dev wallet" options={[1, 3, 4, 5].map((i) => ({ value: String(i), label: `anvil dev account ${i}` }))} />
              </label>
            )}
            <Button className="main-button" disabled={!!busy} onClick={unlock}>
              <Wallet size={16} /> {net === "local" ? "Unlock my V2 account" : "Connect wallet and unlock"}
            </Button>
            {paidTo && note(paidTo.amount ? `You opened a payment request for ${paidTo.amount} USDC: after you unlock, you can check it and choose to pay it.` : "You opened a payment link: after you unlock, you can check its address and choose to send to it.")}
            {net === "elysium" && note("One signature, the same as V1's: it derives your private keys on this device. Nothing is sent anywhere.")}
            {progress}
            {error && note(error, "error")}
          </div>
        </section>
      </div>
    );
  }

  const tokens = [usdc, ...markets.map((m) => m.asset)];
  const tokenOf = (address: string) => tokens.find((t) => t.address === address) ?? usdc;
  const setValue = (k: keyof typeof form) => (v: string) => setForm((f) => ({ ...f, [k]: v }));
  const set = (k: keyof typeof form) => (ev: { target: { value: string } }) => setValue(k)(ev.target.value);
  const market = markets.find((m) => String(m.id) === form.market) ?? markets[0]!;
  const call = calls.filter((c) => c.market === market.id).at(-1);
  const qty = micro(form.qty || "0");
  const limit = micro(form.limit || "0");
  const buy = form.buy === "buy";
  const lock = buy ? (qty * limit * 101n) / 100n / 1_000_000n + 1n : qty;
  const lockToken = buy ? usdc : market.asset;
  const lockSpendable = acct.balance(lockToken.id).spendable;
  const lockNeeded = buy ? lock : qty * market.unit;
  const mine = acct.orders.slice().reverse();
  const STATUS: Record<LiveOrder["status"], string> = { resting: "#ffb27a", settled: "#5fd39a", cancelled: "#8fa3af", reclaimed: "#8fa3af", voided: "#8fa3af", "left out": "#ff6b57" };
  const marketOfOrder = (o: LiveOrder) => markets.find((m) => m.asset.id === BigInt(o.copy.asset));
  const qtyShow = (o: LiveOrder) => {
    const m = marketOfOrder(o);
    return m ? show(o.qty * m.unit, m.asset.decimals) : String(o.qty);
  };
  const minutes = call ? Math.max(0, Math.round((call.callTime - now) / 60)) : 0;
  const utc = (t: number) => new Date(t * 1000).toISOString().slice(11, 16);
  const tokenOptions = tokens.map((t) => ({ value: t.address, label: t.symbol }));
  const amountField = (amountKey: "dep" | "wdAmt" | "sendAmt", tokenKey: "depToken" | "wdToken" | "sendToken", label: string) => (
    <div className="form-row">
      <label>
        {label}
        <div className="input-unit">
          <Input type="number" min="0" step="any" value={form[amountKey]} onChange={set(amountKey)} aria-label={label} />
          <span>{tokenOf(form[tokenKey]).symbol}</span>
        </div>
      </label>
      <label>
        Asset
        <Pick value={form[tokenKey]} onChange={setValue(tokenKey)} label="Asset" options={tokenOptions} />
      </label>
    </div>
  );
  const ticketReady = !!call && !!N.operator && limit > 0n && qty > 0n && market.listed && lockSpendable >= lockNeeded;

  return (
    <div className="v2-app">
      <section className="panel v2-strip">
        <div className="who">
          <strong>Your V2 account</strong>
          <small>
            {acct.wallet.slice(0, 6)}…{acct.wallet.slice(-4)} · shielded address {acct.address.slice(0, 18)}…{" "}
            <button type="button" className="small-link" onClick={() => void navigator.clipboard?.writeText(acct.address)}>
              <Copy size={11} /> copy
            </button>{" "}
            <button type="button" className="small-link" onClick={() => setSharing((x) => !x)}>
              <QrCode size={11} /> {sharing ? "hide" : "share"}
            </button>{" "}
            <button type="button" className="small-link" onClick={() => setBackingUp((x) => !x)}>
              <Download size={11} /> {backingUp ? "hide" : "backup"}
            </button>
          </small>
          {net === "elysium" && (
            <label className="v2-relay-toggle">
              <input type="checkbox" checked={relay} onChange={(e) => setRelay(e.target.checked)} />
              {relay
                ? "Private sending on: Luminary's relayer sends your transfers, withdrawals and orders and pays the gas, so your wallet only appears when you deposit."
                : "Private sending off: transfers, withdrawals and orders are sent from your wallet, which pays the gas and appears on chain."}
            </label>
          )}
        </div>
        <span className={`v2-pill ${open ? "open" : "closed"}`}>{open ? "MARKETS OPEN" : "NOT OPEN YET"}</span>
      </section>
      {sharing && <ShareAddress address={acct.address} />}
      {backingUp && (
        <BackupPanel
          acct={acct}
          chainId={N.chainId}
          pool={N.pool}
          rpc={N.rpc}
          label={(asset) => tokens.find((t) => t.id === asset) ?? usdc}
        />
      )}
      {paidTo && (
        <section className="panel v2-paylink">
          <div className="v2-share-text">
            <strong>{paidTo.amount ? `Payment request: ${paidTo.amount} USDC` : "Payment link: send to this address?"}</strong>
            {paidTo.memo && <span>“{paidTo.memo}”</span>}
            <code>{paidTo.to}</code>
            <small className="muted">
              Check the whole address with the person who sent you the link. Nothing is filled in until you choose it, and nothing is sent until you
              press Send privately. The amount and note come from the link only; they are not stored anywhere.
            </small>
            <span className="v2-share-actions">
              <button
                type="button"
                className="small-link"
                onClick={() => {
                  setForm((f) => ({ ...f, to: paidTo.to, ...(paidTo.amount && usdc ? { sendAmt: paidTo.amount, sendToken: usdc.address } : {}) }));
                  setTab("send");
                  setPaidTo(null);
                }}
              >
                <Send size={12} /> {paidTo.amount ? "Fill in this payment" : "Use this address"}
              </button>
              <button type="button" className="small-link" onClick={() => setPaidTo(null)}>
                Dismiss
              </button>
            </span>
          </div>
        </section>
      )}

      <div className="v2-grid">
        <div className="v2-col">
          <section className="panel">
            <div className="panel-title">
              <div>
                <ShieldCheck size={17} />
                <h2>Shielded balances</h2>
              </div>
              <button type="button" className="small-link" disabled={!!busy} onClick={() => void run("Reading the pool", refresh)}>
                <RefreshCw size={12} /> refresh
              </button>
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Asset</TableHead>
                  <TableHead>Spendable</TableHead>
                  <TableHead>Arriving</TableHead>
                  <TableHead>Notes</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {tokens.map((t) => {
                  const b = acct.balance(t.id);
                  return (
                    <TableRow key={t.address}>
                      <TableCell>
                        <strong>{t.symbol}</strong>
                      </TableCell>
                      <TableCell>{show(b.spendable, t.decimals)}</TableCell>
                      <TableCell>{b.waiting ? show(b.waiting, t.decimals) : "—"}</TableCell>
                      <TableCell>{b.notes}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            <div className="v2-funds">{note("Arriving: in the pool, spendable after the next tree update (about a minute). An order spends one deposit's notes, so keep each deposit large enough for the orders you plan.")}</div>
          </section>

          <section className="panel">
            <div className="panel-title">
              <div>
                <ListOrdered size={17} />
                <h2>Your orders</h2>
              </div>
              <span className="tiny-label">SEALED</span>
            </div>
            {mine.length === 0 ? (
              <div className="v2-funds">{note("No orders yet. Orders you place appear here; nobody else can see them before their call.")}</div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Call</TableHead>
                    <TableHead>Order</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(allOrders ? mine : mine.slice(0, 10)).map((o) => (
                    <TableRow key={o.commitment.toString()}>
                      <TableCell>#{o.id}</TableCell>
                      <TableCell>
                        <strong>
                          {o.buy ? "Buy" : "Sell"} {qtyShow(o)} {marketOfOrder(o)?.asset.symbol ?? ""}
                        </strong>
                        {o.limitUsd !== null && <small>limit ${show(o.limitUsd, 6)}</small>}
                      </TableCell>
                      <TableCell>
                        <span className="v2-status" style={{ color: STATUS[o.status] }}>
                          {o.status}
                        </span>
                      </TableCell>
                      <TableCell>
                        {(o.status === "resting" || o.status === "voided") && (
                          <button type="button" className="small-link" disabled={!!busy} onClick={() => run("Taking the lock back (reclaim proof)", () => acct.cancel(o))}>
                            {o.status === "resting" ? "Cancel" : "Reclaim"}
                          </button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            {mine.length > 10 && (
              <div className="v2-funds">
                <button type="button" className="small-link" onClick={() => setAllOrders((a) => !a)}>
                  {allOrders ? "Show the 10 most recent" : `Show all ${mine.length} orders`}
                </button>
              </div>
            )}
          </section>
        </div>

        <div className="v2-col">
          <section className="panel order-ticket">
            <div className="panel-title">
              <div>
                <LockKeyhole size={17} />
                <h2>Sealed order</h2>
              </div>
              <span className="tiny-label">PRIVATE</span>
            </div>
            <Tabs value={form.buy} onValueChange={setValue("buy")} className="side-tabs">
              <TabsList>
                <TabsTrigger value="buy">Buy</TabsTrigger>
                <TabsTrigger value="sell">Sell</TabsTrigger>
              </TabsList>
            </Tabs>
            <div className="ticket-fields">
              <label>
                Market
                <Pick value={form.market} onChange={setValue("market")} label="Market" options={markets.map((m) => ({ value: String(m.id), label: `${m.asset.symbol} / ${usdc.symbol}${m.listed ? "" : " (closed)"}` }))} />
              </label>
              <div className="form-row">
                <label>
                  Quantity
                  <div className="input-unit">
                    <Input type="number" min="0" step="any" value={form.qty} onChange={set("qty")} aria-label="Quantity" />
                    <span>{market.asset.symbol}</span>
                  </div>
                </label>
                <label>
                  Limit price
                  <div className="input-unit">
                    <Input type="number" min="0" step="any" placeholder="0.00" value={form.limit} onChange={set("limit")} aria-label="Limit price" />
                    <span>USD</span>
                  </div>
                </label>
              </div>
              <div className="ticket-summary">
                <div>
                  <span>Call</span>
                  <span>{call ? `#${call.id} · closes ${utc(call.callTime)} UTC (${minutes} min)` : market.listed ? "next one opens within the hour" : "market closed"}</span>
                </div>
                <div>
                  <span>Order value</span>
                  <span>{limit && qty ? `$${show((qty * limit) / 1_000_000n, 6)}` : "—"}</span>
                </div>
                <div>
                  <span>{buy ? `Locked (${usdc.symbol}, at most paid incl. fee)` : `Locked (${market.asset.symbol})`}</span>
                  <span>{limit && qty ? show(lockNeeded, lockToken.decimals) : "—"}</span>
                </div>
                <div>
                  <span>Your spendable {lockToken.symbol}</span>
                  <span>{show(lockSpendable, lockToken.decimals)}</span>
                </div>
              </div>
              {limit > 0n && qty > 0n && lockSpendable < lockNeeded && note(`Not enough shielded ${lockToken.symbol}: deposit some first.`)}
              <Button className="main-button" disabled={!!busy || !ticketReady} onClick={() => call && run("Sealing and proving your order on this device", () => acct.placeSpot(call.id, { buy, qty, limitUsd: limit, lock }))}>
                <LockKeyhole size={16} /> Place sealed order
              </Button>
              {note("Sealed to the operator and to you; the chain sees only a commitment. Every order in the call clears at one price, within 5% of the Chainlink reference. A call needs at least two orders, or it closes empty and you reclaim your lock.")}
            </div>
          </section>

          <section className="panel">
            <div className="panel-title">
              <div>
                <ArrowLeftRight size={17} />
                <h2>Funds</h2>
              </div>
            </div>
            <Tabs value={tab} onValueChange={setTab} className="side-tabs">
              <TabsList>
                <TabsTrigger value="deposit">Deposit</TabsTrigger>
                <TabsTrigger value="withdraw">Withdraw</TabsTrigger>
                <TabsTrigger value="send">Send</TabsTrigger>
                <TabsTrigger value="exit">Exit</TabsTrigger>
              </TabsList>
            </Tabs>
            <div className="ticket-fields">
              {tab === "deposit" && (
                <>
                  {amountField("dep", "depToken", "Amount")}
                  <Button className="main-button" disabled={!!busy || !open || !Number(form.dep)} onClick={() => run("Depositing: approve if asked, then the deposit (proven on this device)", () => acct.deposit(tokenOf(form.depToken).id, parseUnits(form.dep, tokenOf(form.depToken).decimals)))}>
                    <ArrowDownToLine size={16} /> Deposit
                  </Button>
                  {note("From your wallet into the shielded pool. Screening runs every minute: a new deposit can be traded or withdrawn a minute or two after it lands.")}
                </>
              )}
              {tab === "withdraw" && (
                <>
                  {amountField("wdAmt", "wdToken", "Amount")}
                  <Button className="main-button" disabled={!!busy || !Number(form.wdAmt)} onClick={() => run("Withdrawing to your wallet (proven on this device)", () => acct.withdraw(tokenOf(form.wdToken).id, parseUnits(form.wdAmt, tokenOf(form.wdToken).decimals), acct.wallet))}>
                    <ArrowUpFromLine size={16} /> Withdraw to my wallet
                  </Button>
                  {note(`To ${acct.wallet.slice(0, 6)}…${acct.wallet.slice(-4)}, the wallet you unlocked with.`)}
                </>
              )}
              {tab === "send" && (
                <>
                  {amountField("sendAmt", "sendToken", "Amount")}
                  <label>
                    To (shielded address)
                    <Input value={form.to} onChange={set("to")} placeholder="lm…" aria-label="Shielded address" />
                  </label>
                  <Button className="main-button" disabled={!!busy || !form.to || !Number(form.sendAmt)} onClick={() => run("Sending privately (proven on this device)", () => acct.transfer(tokenOf(form.sendToken).id, parseUnits(form.sendAmt, tokenOf(form.sendToken).decimals), form.to.trim()))}>
                    <Send size={16} /> Send privately
                  </Button>
                  {note("Stays inside the pool: only the receiver can open the note. Nothing public says who or how much.")}
                </>
              )}
              {tab === "exit" && (
                <>
                  {note("Emergency exit (ragequit): takes value from your own deposits straight back to the address that made each one. It needs no screening, no operator and no relayer, and no pause can stop it. It is public: it shows which deposit the value came from, and your wallet sends it and pays the gas. For an ordinary withdrawal use Withdraw.")}
                  {acct.exits().map((e) => {
                    const t = tokens.find((x) => BigInt(x.address) === e.asset);
                    const sym = `${t?.symbol ?? "tokens"}${e.kind === 1n ? " margin" : ""}`;
                    const own = e.depositor.toLowerCase() === acct.wallet.toLowerCase();
                    const to = `${e.depositor.slice(0, 6)}…${e.depositor.slice(-4)}`;
                    return (
                      <div key={`${e.label}:${e.kind}:${e.asset}`} className="v2-exit">
                        <Button className="main-button" disabled={!!busy || !t} onClick={() => run(`Exiting ${show(e.now, t!.decimals)} ${sym} to ${to} (proven on this device, sent from your wallet)`, () => acct.ragequit(e))}>
                          <DoorOpen size={16} /> Exit {t ? show(e.now, t.decimals) : "?"} {sym} to {own ? "this wallet" : to}
                        </Button>
                        {!own && note(`This deposit came in over the lane to your exit address ${to}: the exit pays that address, and sending it from this wallet links the two on chain.`)}
                        {e.notes > 2 && t && note(`This deposit has ${show(e.amount, t.decimals)} ${sym} in ${e.notes} notes; one exit takes the two largest. Exit again for the rest.`)}
                      </div>
                    );
                  })}
                  {!acct.exits().length && note("Nothing to exit. Only your own deposits can be exited: a note someone sent you would go back to them, so withdraw it normally instead. A new deposit can be exited once it is in the tree, a minute or two after it lands.")}
                </>
              )}
            </div>
          </section>
          {progress}
          {error && note(error, "error")}
        </div>
      </div>
    </div>
  );
}

function Pick({ value, onChange, options, label }: { value: string; onChange: (v: string) => void; options: { value: string; label: string }[]; label: string }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="field-select" aria-label={label}>
        <SelectValue placeholder="None available" />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Post-quantum encrypted backup (shielded/v2/backup.ts): download this account's notes and orders sealed with ML-KEM-768
 * and a classical key to its own keys, or open a backup and check every note against the chain. */
function BackupPanel({ acct, chainId, pool, rpc, label }: { acct: V2LiveAccount; chainId: number; pool: string; rpc: string; label: (asset: bigint) => { symbol: string; decimals: number } }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState<{ b: Backup; r: ReturnType<typeof checkBackup> } | null>(null);
  const download = async () => {
    setError(null);
    const text = await makeBackup(acct, chainId, pool);
    const url = URL.createObjectURL(new Blob([text], { type: "application/octet-stream" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `luminary-v2-backup-${new Date().toISOString().slice(0, 10)}.lmb`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const open = async (file: File) => {
    setBusy(true);
    setError(null);
    try {
      const b = await openBackup(acct, await file.text());
      if (b.chainId !== chainId || b.pool.toLowerCase() !== pool.toLowerCase()) throw new Error("this backup is of another V2 pool");
      await acct.sync();
      // spent or not, straight from the pool: each note's nullifier
      const p = new Contract(pool, ["function spent(bytes32) view returns (bool)"], new JsonRpcProvider(rpc, undefined, { staticNetwork: true }));
      const spentSet = new Set<string>();
      for (const n of b.notes) if (await p.getFunction("spent")(hex(nullifier(acct.keys.secret, BigInt(n.commitment), BigInt(n.index))))) spentSet.add(n.commitment);
      setOpened({ b, r: checkBackup(b, acct.leaves, (n) => spentSet.has(n.commitment)) });
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };
  return (
    <section className="panel v2-share">
      <div className="v2-share-text">
        <strong>Encrypted backup</strong>
        <span className="v2-share-actions">
          <button type="button" className="small-link" onClick={() => void download()}>
            <Download size={12} /> download a backup
          </button>
          <label className="small-link" style={{ cursor: "pointer" }}>
            <Upload size={12} /> open a backup
            <input type="file" accept=".lmb,text/plain" hidden onChange={(e) => e.target.files?.[0] && void open(e.target.files[0])} />
          </label>
        </span>
        {busy && (
          <small className="muted">
            <Loader2 size={12} className="spin" /> Opening it and checking every note against the chain…
          </small>
        )}
        {error && <small className="verify-bad">{error}</small>}
        {opened && (
          <small className="muted">
            Backup of {new Date(opened.b.at).toLocaleString()}: {opened.b.notes.length} notes. On the chain now: {opened.r.found} found
            {opened.r.spentSince ? `, ${opened.r.spentSince} spent since` : ""}
            {opened.r.missing.length ? `, ${opened.r.missing.length} not in this pool` : ""}. Still unspent:{" "}
            {Object.entries(opened.r.unspent).length
              ? Object.entries(opened.r.unspent)
                  .map(([k, v]) => {
                    const [kind, asset] = k.split(":");
                    const t = label(BigInt(asset!));
                    return `${show(v, t.decimals)} ${t.symbol}${kind === "1" ? " (margin)" : ""}`;
                  })
                  .join(", ")
              : "nothing"}
            .
          </small>
        )}
        <small className="muted">
          Your notes and orders in one file, sealed with ML-KEM-768 and a classical key to this account's own keys: safe to keep anywhere (a cloud
          drive, an email to yourself). Only this wallet's signature opens it, on any device, and every note in it is checked against the chain
          with no Luminary server involved. Your balance can always be rebuilt from the chain with your wallet; the backup is your own sealed
          copy of it.
        </small>
      </div>
    </section>
  );
}

/** Your shielded address to share: a QR code, the address and a link that opens V2's Send tab addressed to you. Showing
 * it reveals nothing about your balance or activity; it is how others send to you privately. */
function ShareAddress({ address }: { address: string }) {
  const [svg, setSvg] = useState("");
  const [copied, setCopied] = useState("");
  const [ask, setAsk] = useState({ amount: "", memo: "" });
  const link = payLink(typeof window === "undefined" ? "https://useluminaries.com" : window.location.origin, address, ask.amount.trim(), ask.memo);
  const asking = link.includes("amount=");
  // the QR holds the address, or the request link once an amount is set (a phone camera opens it straight in V2)
  const qrText = asking ? link : address;
  useEffect(() => {
    void import("qrcode").then((QR) =>
      QR.toString(qrText, { type: "svg", margin: 2, errorCorrectionLevel: asking ? "L" : "M", color: { dark: "#07090b", light: "#e8f1f5" } }).then(setSvg),
    );
  }, [qrText, asking]);
  const copy = (what: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    setCopied(what);
    setTimeout(() => setCopied(""), 1500);
  };
  return (
    <section className="panel v2-share">
      {/* the SVG is the qrcode library's own output for this address */}
      <div className="v2-qr" aria-label={asking ? "QR code of your payment request" : "QR code of your shielded address"} dangerouslySetInnerHTML={{ __html: svg }} />
      <div className="v2-share-text">
        <strong>Receive privately</strong>
        <code>{address}</code>
        <span className="v2-share-actions">
          <button type="button" className="small-link" onClick={() => copy("address", address)}>
            <Copy size={12} /> {copied === "address" ? "copied" : "copy address"}
          </button>
          <button type="button" className="small-link" onClick={() => copy("link", link)}>
            <Copy size={12} /> {copied === "link" ? "copied" : asking ? "copy request link" : "copy payment link"}
          </button>
          {typeof navigator !== "undefined" && "share" in navigator && (
            <button type="button" className="small-link" onClick={() => void navigator.share({ title: asking ? `Pay me ${ask.amount.trim()} USDC on Luminary` : "Send to me on Luminary", url: link }).catch(() => {})}>
              <Share2 size={12} /> share
            </button>
          )}
        </span>
        <span className="v2-request">
          <Input value={ask.amount} onChange={(e) => setAsk((a) => ({ ...a, amount: e.target.value }))} inputMode="decimal" placeholder="Request an amount (USDC)" aria-label="Requested amount in USDC" />
          <Input value={ask.memo} maxLength={MEMO_MAX} onChange={(e) => setAsk((a) => ({ ...a, memo: e.target.value }))} placeholder="Note (optional)" aria-label="Note for the request" />
        </span>
        {asking && (
          <small className="muted">
            A payment request: the link and QR open V2 with your address and {ask.amount.trim()} USDC filled in, for the payer to check and send privately. The amount and note travel only in the link.
          </small>
        )}
        <small className="muted">
          Anyone can send to this address from their own V2 account; only you can open what arrives, and payments to it are sealed
          post-quantum (ML-KEM-768). Sharing it reveals nothing about your balance or your trades. The payment link opens V2 and offers
          your address to send to, after the sender checks it. Your old, shorter address still works.
        </small>
      </div>
    </section>
  );
}
