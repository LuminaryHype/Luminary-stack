// The V2 app's account: a real V2 account read only from the chain. Unlock with one wallet signature (V1's message: the
// same private identity across V1 and V2); deposit, send privately to a shielded address, withdraw; place sealed spot
// orders in each market's collecting call and cancel them; fills appear once the keeper (scripts/keeper-v2.ts) settles
// the call. Every proof is made in this browser.
//   net "elysium": the live V2 spot pool on Elysium (contracts/deployments/99901-v2.json) with the browser wallet; the
//   account syncs from the server's log index and proves its deposit in the screening gate's association set.
//   net "local": the local anvil deployment with anvil's dev accounts (dev server only).
import type { CompiledCircuit } from "@noir-lang/noir_js";
import { BrowserProvider, Contract, HDNodeWallet, Interface, JsonRpcProvider, Mnemonic, formatUnits, parseUnits } from "ethers";
import { useCallback, useEffect, useState } from "react";
import { CHAIN_HEX, CONFIG } from "@/lib/luminary-config";
import { injectedWallet } from "@/lib/luminary-client";
import { KEY_MESSAGE, keysFromSignature, shieldedAddress } from "@/shielded/crypto";
import { type Input, prove } from "@/shielded/prove";
import { ready } from "@/shielded/protocol";
import { type LiveOrder, V2LiveAccount } from "@/shielded/v2/account";
import { proverThreads } from "@/shielded/v2/theater";

export type Net = "elysium" | "local";
const deployments = import.meta.glob<Record<string, string>>("../../contracts/deployments/{31337,99901}-v2*.json", { eager: true, import: "default" });
// the four circuits a browser proves, copied from circuits_v2/target (source map emptied: it names the build machine's
// folders); refresh them whenever those circuits are recompiled
const circuits = import.meta.glob("../shielded/v2/circuits/*.json");
const NETS = {
  elysium: (() => {
    const d = deployments["../../contracts/deployments/99901-v2.json"];
    return d && { chainId: 99901, rpc: CONFIG.rpcUrl, pool: d.PoolV2!, registry: d.MarketRegistry!, usdc: d.usdc!, operator: d.operatorViewPub, markets: [1, 2, 3, 4] };
  })(),
  local: (() => {
    const d = deployments["../../contracts/deployments/31337-v2.json"];
    const op = deployments["../../contracts/deployments/31337-v2-operator.json"];
    return d && { chainId: 31337, rpc: "http://127.0.0.1:8545", pool: d.PoolV2H!, registry: d.MarketRegistry!, usdc: d.usdc!, operator: op?.viewPub, markets: [1] };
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

async function proveIn(circuit: string, inputs: Record<string, unknown>) {
  const load = circuits[`../shielded/v2/circuits/${circuit}.json`];
  if (!load) throw new Error(`${circuit} is not available here`);
  const c = ((await load()) as { default: CompiledCircuit }).default;
  return (await prove(c, inputs as Record<string, Input>, proverThreads())).proof;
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
  const [form, setForm] = useState({ dep: "30", depToken: "", to: "", sendAmt: "5", sendToken: "", wdAmt: "5", wdToken: "", market: "1", qty: "0.01", limit: "", buy: "buy" });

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
        send = async (to, data, value = 0n) => {
          await switchChain();
          const r = await (await signer.sendTransaction({ to, data, value })).wait();
          if (r?.status !== 1) throw new Error("The transaction failed on chain.");
          return r.hash;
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
      setForm((f) => ({ ...f, depToken: q.address, sendToken: q.address, wdToken: q.address }));
      const a = new V2LiveAccount(keysFromSignature(await sign(KEY_MESSAGE)), wallet, {
        rpcUrl: N.rpc,
        chainId: N.chainId,
        pool: N.pool,
        send,
        prove: proveIn,
        operatorViewPub: N.operator ?? "",
        ...(net === "elysium"
          ? {
              feed: async (after: number) => ((await (await fetch(`/api/v2/logs?after=${after}`)).json()) as { data: { logs: { id: number; topics: string[]; data: string }[] } }).data.logs,
              association: async () => ((await (await fetch("/api/v2/association")).json()) as { data: { association: { root: string; labels: string[] } | null } }).data.association,
            }
          : {}),
      });
      setAcct(await a.sync());
    });

  if (!acct || !usdc) {
    return (
      <div className="verify-row">
        <span style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          {net === "local" && (
            <label>
              Wallet{" "}
              <select value={who} onChange={(e) => setWho(Number(e.target.value))}>
                {[1, 3, 4, 5].map((i) => (
                  <option key={i} value={i}>
                    anvil dev account {i}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button type="button" className="exit-link" disabled={!!busy} onClick={unlock}>
            {net === "local" ? "Unlock my V2 account" : "Connect wallet and unlock"}
          </button>
        </span>
        {net === "elysium" && <small className="muted">One signature, the same as V1's: it derives your private keys on this device. Nothing is sent.</small>}
        {busy && <small className="muted">{busy}…</small>}
        {error && <small style={{ color: "#ff6b57" }}>{error}</small>}
      </div>
    );
  }

  const tokens = [usdc, ...markets.map((m) => m.asset)];
  const tokenOf = (address: string) => tokens.find((t) => t.address === address) ?? usdc;
  const set = (k: keyof typeof form) => (ev: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: ev.target.value }));
  const market = markets.find((m) => String(m.id) === form.market) ?? markets[0]!;
  const call = calls.filter((c) => c.market === market.id).at(-1);
  const qty = micro(form.qty);
  const limit = micro(form.limit || "0");
  const lock = form.buy === "buy" ? (qty * limit * 101n) / 100n / 1_000_000n + 1n : qty;
  const mine = acct.orders.slice().reverse();
  const STATUS: Record<LiveOrder["status"], string> = { resting: "#ffb27a", settled: "#5fd39a", cancelled: "#8fa3af", reclaimed: "#8fa3af", voided: "#8fa3af", "left out": "#ff6b57" };
  const symbolOf = (id: number) => markets.find((m) => m.id === id)?.asset.symbol ?? `market ${id}`;
  const marketOfOrder = (o: LiveOrder) => markets.find((m) => m.asset.address.toLowerCase() === o.copy.asset.toLowerCase() || m.asset.id === BigInt(o.copy.asset));
  const qtyShow = (o: LiveOrder) => {
    const m = marketOfOrder(o);
    return m ? show(o.qty * m.unit, m.asset.decimals) : String(o.qty);
  };
  const tokenSelect = (k: "depToken" | "sendToken" | "wdToken") => (
    <select value={form[k]} onChange={set(k)}>
      {tokens.map((t) => (
        <option key={t.address} value={t.address}>
          {t.symbol}
        </option>
      ))}
    </select>
  );

  return (
    <div className="verify-list">
      {!open && <div className="verify-row" style={{ borderColor: "#ffb27a55" }}><strong>V2 is not open yet</strong><small className="muted">Deposits and orders open once the markets are listed. You can unlock and look around.</small></div>}
      <div className="verify-row">
        <strong>Your V2 account</strong>
        <small className="muted" style={{ wordBreak: "break-all" }}>
          {acct.wallet} · shielded address {shieldedAddress(acct.keys)}
        </small>
        <table className="stats-table" style={{ marginTop: 6 }}>
          <thead>
            <tr>
              <th>Asset</th>
              <th>Spendable</th>
              <th>Waiting for the next append</th>
              <th>Notes</th>
            </tr>
          </thead>
          <tbody>
            {tokens.map((t) => {
              const b = acct.balance(t.id);
              return (
                <tr key={t.address}>
                  <td>{t.symbol}</td>
                  <td>{show(b.spendable, t.decimals)}</td>
                  <td>{show(b.waiting, t.decimals)}</td>
                  <td>{b.notes}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="verify-row">
        <strong>Move funds</strong>
        <span style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", fontSize: 13 }}>
          <input value={form.dep} onChange={set("dep")} style={{ width: 80 }} aria-label="deposit amount" />
          {tokenSelect("depToken")}
          <button type="button" className="exit-link" disabled={!!busy || !open} onClick={() => run("Depositing (approve if needed, then a deposit_v2 proof)", () => acct.deposit(tokenOf(form.depToken).id, parseUnits(form.dep, tokenOf(form.depToken).decimals)))}>
            Deposit
          </button>
        </span>
        <span style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", fontSize: 13 }}>
          <input value={form.sendAmt} onChange={set("sendAmt")} style={{ width: 80 }} aria-label="send amount" />
          {tokenSelect("sendToken")} to
          <input value={form.to} onChange={set("to")} placeholder="lm… shielded address" style={{ width: 240 }} aria-label="shielded address" />
          <button type="button" className="exit-link" disabled={!!busy || !form.to} onClick={() => run("Sending privately (transact_v2 proof)", () => acct.transfer(tokenOf(form.sendToken).id, parseUnits(form.sendAmt, tokenOf(form.sendToken).decimals), form.to.trim()))}>
            Send privately
          </button>
        </span>
        <span style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", fontSize: 13 }}>
          <input value={form.wdAmt} onChange={set("wdAmt")} style={{ width: 80 }} aria-label="withdraw amount" />
          {tokenSelect("wdToken")}
          <button type="button" className="exit-link" disabled={!!busy} onClick={() => run("Withdrawing to your wallet (transact_v2 proof)", () => acct.withdraw(tokenOf(form.wdToken).id, parseUnits(form.wdAmt, tokenOf(form.wdToken).decimals), acct.wallet))}>
            Withdraw to my wallet
          </button>
        </span>
        <small className="muted">An order or withdrawal spends one deposit's notes: keep each deposit large enough for the orders you plan.</small>
      </div>

      <div className="verify-row">
        <strong>Trade</strong>
        <span style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", fontSize: 13 }}>
          <select value={form.market} onChange={set("market")} aria-label="market">
            {markets.map((m) => (
              <option key={m.id} value={m.id}>
                {m.asset.symbol} / {usdc.symbol}
                {m.listed ? "" : " (closed)"}
              </option>
            ))}
          </select>
          <select value={form.buy} onChange={set("buy")}>
            <option value="buy">Buy</option>
            <option value="sell">Sell</option>
          </select>
          <input value={form.qty} onChange={set("qty")} style={{ width: 70 }} aria-label="quantity" /> {market.asset.symbol} at $
          <input value={form.limit} onChange={set("limit")} placeholder="limit" style={{ width: 80 }} aria-label="limit price" /> or better
          <button
            type="button"
            className="exit-link"
            disabled={!!busy || !call || !N.operator || !limit || !market.listed}
            onClick={() => call && run("Sealing and proving the order (order_validity_v2 proof)", () => acct.placeSpot(call.id, { buy: form.buy === "buy", qty, limitUsd: limit, lock }))}
          >
            Place sealed order
          </button>
        </span>
        <small className="muted">
          {call
            ? `Call ${call.id} collects for ${Math.max(0, Math.round((call.callTime - now) / 60))} more minutes; then every sealed order in it clears at one price.`
            : market.listed
              ? "No call is collecting in this market right now: the next one opens within the hour."
              : "This market is not open yet."}{" "}
          {!limit ? "Enter a limit price." : form.buy === "buy" ? `Locks up to ${show(lock, 6)} ${usdc.symbol} (the most it pays, with room for the fee).` : `Locks ${form.qty} ${market.asset.symbol}.`} The chain sees only a commitment.
        </small>
        {mine.length > 0 && (
          <table className="stats-table" style={{ marginTop: 6 }}>
            <thead>
              <tr>
                <th>Call</th>
                <th>Order</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {mine.map((o) => (
                <tr key={o.commitment.toString()}>
                  <td>{o.id}</td>
                  <td>
                    {o.buy ? "Buy" : "Sell"} {qtyShow(o)} {marketOfOrder(o)?.asset.symbol ?? symbolOf(0)}
                    {o.limitUsd !== null ? ` at $${show(o.limitUsd, 6)}` : ""}
                  </td>
                  <td style={{ color: STATUS[o.status], textTransform: "uppercase", fontFamily: "monospace", fontSize: 12 }}>{o.status}</td>
                  <td>
                    {(o.status === "resting" || o.status === "voided") && (
                      <button type="button" className="exit-link" disabled={!!busy} onClick={() => run("Taking the lock back (reclaim_v2 proof)", () => acct.cancel(o))}>
                        {o.status === "resting" ? "Cancel" : "Reclaim"}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {busy && <small className="muted">{busy}…</small>}
      {error && <small style={{ color: "#ff6b57" }}>{error}</small>}
    </div>
  );
}
