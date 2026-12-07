// The local perps stage shared by scripts/ticket.check.ts and scripts/perps-account.check.ts: on anvil
// (contracts/deployments/31337-v2.json, anvil's dev accounts), HyperCore played with the Foundry suite's simulation
// (contracts/test/v2/CoreDesk.t.sol: MockPrecompile at every read precompile, MockCoreWriter at CoreWriter; needs a
// `forge build`) with BTC (perp 0) at $60,000 and the desk's account; a margin perp listed (market 201, 10x, 1%
// maintenance, $300 grid); the bb.js prover; and the perps keeper (src/shielded/v2/ticketKeeper.ts) with HyperCore's
// fills supplied by `deliver`. `runCall` drives one call through the keeper.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import { Noir } from "@noir-lang/noir_js";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import {
  AbiCoder,
  Contract,
  HDNodeWallet,
  Interface,
  JsonRpcProvider,
  Mnemonic,
  NonceManager,
  Wallet,
  ZeroAddress,
} from "ethers";
import { proveTicketShards } from "../circuits_v2/prove-shards";
import { KEY_MESSAGE, keysFromSignature } from "../src/shielded/crypto";
import { ready } from "../src/shielded/protocol";
import { appendQueued, logsOf } from "../src/shielded/v2/keeper";
import { pqKeys } from "../src/shielded/v2/pq";
import {
  type TicketKeeperDeps,
  TICKETS,
  confirmHedge,
  hedgeNet,
  pinDue,
  scheduleTicketCall,
  settlePinned,
} from "../src/shielded/v2/ticketKeeper";

export const PERP = 201;
export const STEP = 300_000_000n;
export const REF = 60_000_000_000n;
const BTC = 0; // perp index, szDecimals 5: a lot is 10 micro-units, a raw price is micro-USD / 10^5
const LOT = 10n;
const MARKET_T =
  "tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed)";
const ERC20 = new Interface([
  "function transfer(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);
const SIM = new Interface([
  "function set(bytes,bytes)",
  "function count() view returns (uint256)",
  "function actions(uint256) view returns (address sender, bytes data)",
]);
const CORE_WRITER = "0x3333333333333333333333333333333333333333";
const at = (a: string) => "0x" + a.slice(2).padStart(40, "0");
const [POSITION, MARK_PX, ORACLE_PX, L1_BLOCK, ASSET_INFO, MARGIN, EXISTS] = [
  "0x800",
  "0x806",
  "0x807",
  "0x809",
  "0x80a",
  "0x80f",
  "0x810",
].map(at);
const READS = [
  POSITION,
  MARK_PX,
  ORACLE_PX,
  L1_BLOCK,
  ASSET_INFO,
  MARGIN,
  EXISTS,
  ...["0x801", "0x808", "0x80b", "0x80c"].map(at),
];
const abi = AbiCoder.defaultAbiCoder();

export async function perpsLocal(rpc = "http://127.0.0.1:8545") {
  await ready();
  const provider = new JsonRpcProvider(rpc, undefined, {
    pollingInterval: 200,
    staticNetwork: true,
  });
  if (Number((await provider.getNetwork()).chainId) !== 31337)
    throw new Error("local chain only (anvil's public dev accounts)");
  const D = JSON.parse(readFileSync("contracts/deployments/31337-v2.json", "utf8")) as Record<
    string,
    string
  >;
  const [POOL, TD, DESK, BOOK, REG, USDC] = [
    D.PoolV2H!,
    D.TicketDesk!,
    D.CoreDesk!,
    D.TicketBook!,
    D.MarketRegistry!,
    D.usdc!,
  ];
  const ANVIL = Mnemonic.fromPhrase("test test test test test test test test test test test junk");
  const hd = (i: number) =>
    HDNodeWallet.fromMnemonic(ANVIL, `m/44'/60'/0'/0/${i}`).connect(provider);
  const fromWallet =
    (w: NonceManager) =>
    async (to: string, data: string, value = 0n) => {
      const r = await (await w.sendTransaction({ to, data, value })).wait();
      if (r?.status !== 1) throw new Error("reverted");
      return r.hash;
    };
  const send = fromWallet(new NonceManager(hd(0))); // owns everything; scheduler, funding keeper and CoreDesk keeper
  const operator = keysFromSignature(await hd(2).signMessage(KEY_MESSAGE)); // as scripts/keeper-v2.ts on the local chain
  const operatorPq = pqKeys(operator.viewPriv).publicKey;
  // straight to the node: getBlock("latest") may answer from ethers' 250 ms request cache, a block behind after a warp
  const now = async () =>
    Number((await provider.send("eth_getBlockByNumber", ["latest", false])).timestamp);
  const warp = async (s: number) => {
    // from the last block's time (a burst of blocks runs ahead of the clock evm_increaseTime counts from)
    await provider.send("evm_setNextBlockTimestamp", [(await now()) + s]);
    await provider.send("evm_mine", []);
  };

  // provers: bb.js for the small circuits, bb natively for the clearing shards (the keeper's)
  const api = await Barretenberg.new({ threads: 8 });
  const compiled: Record<string, CompiledCircuit> = {};
  const toInput = (v: unknown): unknown =>
    typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? v.map(toInput) : v;
  const prove = async (circuit: string, inputs: Record<string, unknown>) => {
    const path =
      circuit === "tree_update"
        ? "circuits/target/tree_update.json"
        : `circuits_v2/target/${circuit}.json`;
    const c = (compiled[path] ??= JSON.parse(readFileSync(path, "utf8")) as CompiledCircuit);
    const { witness } = await new Noir(c).execute(
      Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, toInput(v)])) as InputMap,
    );
    return (
      await new UltraHonkBackend(c.bytecode, api).generateProof(witness, { verifierTarget: "evm" })
    ).proof;
  };

  // HyperCore: the simulation's code at the precompile addresses, answers set per input
  const art = (name: string) =>
    (
      JSON.parse(readFileSync(`contracts/out/CoreDesk.t.sol/${name}.json`, "utf8")) as {
        deployedBytecode: { object: string };
      }
    ).deployedBytecode.object;
  for (const [addrs, code] of [
    [READS, art("MockPrecompile")],
    [[CORE_WRITER], art("MockCoreWriter")],
  ] as const)
    for (const a of addrs)
      if ((await provider.getCode(a)) !== code) await provider.send("anvil_setCode", [a, code]);
  const setRead = (to: string, input: string, output: string) =>
    send(to, SIM.encodeFunctionData("set", [input, output]));
  const prices = async (usd: bigint) => {
    for (const to of [ORACLE_PX, MARK_PX])
      await setRead(to, abi.encode(["uint32"], [BTC]), abi.encode(["uint64"], [usd / 100_000n]));
  };
  const position = (szi: bigint) =>
    setRead(
      POSITION,
      abi.encode(["address", "uint16"], [DESK, BTC]),
      abi.encode(["int64", "uint64", "int64", "uint32", "bool"], [szi, 0, 0, 20, false]),
    );
  const desk = new Contract(
    DESK,
    [
      "function expectedSzi(uint32) view returns (int64)",
      "function openIntentOf(uint32) view returns (uint256)",
      "function intents(uint256) view returns (tuple(uint64 callId, uint32 market, uint32 perp, uint8 szDecimals, uint8 status, int64 size, uint64 limitPx, int64 startSzi, uint64 openedAt, int64 filled, uint64 avgPx))",
      "function fail(uint256)",
      "function slippageBps() view returns (uint16)",
    ],
    provider,
  );
  await setRead(L1_BLOCK, "0x", abi.encode(["uint64"], [1_242_000_000]));
  await setRead(
    ASSET_INFO,
    abi.encode(["uint32"], [BTC]),
    abi.encode(["tuple(string,uint32,uint8,uint8,bool)"], [["BTC", 56, 5, 40, false]]),
  );
  await setRead(EXISTS, abi.encode(["address"], [DESK]), abi.encode(["bool"], [true]));
  await setRead(
    MARGIN,
    abi.encode(["uint32", "address"], [0, DESK]),
    abi.encode(
      ["int64", "uint64", "uint64", "int64"],
      [1_000_000_000_000n, 0, 0, 1_000_000_000_000n],
    ),
  );
  await prices(REF);
  const open = BigInt(await desk.getFunction("openIntentOf")(BTC));
  if (open !== 0n) {
    // an intent left open by an interrupted run: it never filled
    await position(BigInt((await desk.getFunction("intents")(open - 1n)).startSzi));
    await warp(3_601);
    await send(DESK, desk.interface.encodeFunctionData("fail", [open - 1n]));
  }
  let szi = BigInt(await desk.getFunction("expectedSzi")(BTC));
  await position(szi);

  // the margin perp
  await send(
    REG,
    new Interface([`function setMarket(uint32,${MARKET_T})`]).encodeFunctionData("setMarket", [
      PERP,
      [1, 1, ZeroAddress, USDC, ZeroAddress, BTC, 1, 100, 60, 300, 100, 0, 0, 10_000_000n, 1, true],
    ]),
  );
  const book = new Contract(
    BOOK,
    [
      "function stepOf(uint32) view returns (uint128)",
      "function setStep(uint32,uint128,uint16)",
      "function generation(uint32,bool,uint128) view returns (uint32)",
    ],
    provider,
  );
  if (BigInt(await book.getFunction("stepOf")(PERP)) === 0n)
    await send(BOOK, book.interface.encodeFunctionData("setStep", [PERP, STEP, 100]));
  const T = new Contract(TD, TICKETS, provider);
  const balance = async (who: string) =>
    BigInt(await provider.call({ to: USDC, data: ERC20.encodeFunctionData("balanceOf", [who]) }));
  const pay = (to: string, amount: bigint) =>
    send(USDC, ERC20.encodeFunctionData("transfer", [to, amount]));

  // the keeper, with HyperCore's fills as `deliver` played them
  const delivered = new Map<number, { filled: bigint; avgPx: bigint }>();
  const k: TicketKeeperDeps = {
    rpcUrl: rpc,
    tickets: TD,
    fromBlock: 0,
    send,
    prove,
    proveShards: proveTicketShards,
    operator,
    fills: async (t) => delivered.get(t.id) ?? null,
    fundingRate: async () => 100n, // 0.01% an hour, longs pay
    log: (m) => console.log("  keeper:", m),
  };
  const tree = { rpcUrl: rpc, pool: POOL, fromBlock: 0, send, prove };
  const leaves = async () => {
    const all: bigint[] = [];
    for (const l of await logsOf(provider, POOL, [
      new Interface(["event Committed(uint256 indexed index, bytes32 commitment)"]).getEvent(
        "Committed",
      )!.topicHash,
    ]))
      all[Number(BigInt(l.topics[1]!))] = BigInt(l.data);
    const size = Number(
      await new Contract(
        POOL,
        ["function treeSize() view returns (uint256)"],
        provider,
      ).getFunction("treeSize")(),
    );
    return all.slice(0, size);
  };
  /** Delivers CoreWriter's last order on "HyperCore": `lotsOf(lots)` of it fill at `avgPx`; the desk's position moves. */
  async function deliver(intent: number, avgPx: bigint, lotsOf = (lots: bigint) => lots) {
    const w = new Contract(CORE_WRITER, SIM, provider);
    const { sender, data } = await w.getFunction("actions")(
      BigInt(await w.getFunction("count")()) - 1n,
    );
    assert.equal(sender, DESK);
    const [perp, isBuy, , sz] = abi.decode(
      ["uint32", "bool", "uint64", "uint64", "bool", "uint8", "uint128"],
      "0x" + (data as string).slice(10),
    );
    assert.equal(Number(perp), BTC);
    const lots = lotsOf(BigInt(sz) / 100n / LOT);
    szi += isBuy ? lots : -lots;
    await position(szi);
    delivered.set(intent, { filled: (isBuy ? 1n : -1n) * lots * LOT, avgPx });
  }
  /** A funded fresh wallet (gas and `usdc`) and its sender. */
  async function wallet(usdc: bigint) {
    const w = Wallet.createRandom().connect(provider);
    await pay(w.address, usdc);
    await send(w.address, "0x", 10n ** 18n);
    return { w, send: fromWallet(new NonceManager(w)) };
  }

  /**
   * One call through the keeper: schedule, `place` its orders, pin, hedge, deliver (`lotsOf` of the IOC at `avgPx`),
   * confirm after CoreDesk's delay, settle, append. Returns what the keeper did and each slot's sealed result.
   */
  async function runCall(
    place: (id: number) => Promise<unknown>,
    avgPx: bigint,
    lotsOf?: (lots: bigint) => bigint,
  ) {
    const callTime = (await now()) + 600;
    const id = await scheduleTicketCall(k, PERP, callTime);
    k.since = id; // earlier calls on this chain are not this run's
    await place(id);
    await warp(callTime - (await now()));
    assert.deepEqual(await pinDue(k), [id]);
    const hedged = await hedgeNet(k);
    assert.equal(hedged.length, 1);
    const c = await T.getFunction("calls")(id);
    assert.notEqual(BigInt(c.intent), 0n, "the net is at least a lot: CoreDesk got an intent");
    await deliver(Number(c.intent) - 1, avgPx, lotsOf);
    assert.deepEqual(await confirmHedge(k), [], "nothing is confirmed before CoreDesk's delay");
    await warp(31);
    assert.equal((await confirmHedge(k)).length, 1);
    const settled = await settlePinned(k);
    assert.equal(settled.length, 1, "the call settled");
    assert.ok((await T.getFunction("calls")(id)).settled);
    await appendQueued(tree);
    const l = new Set(await leaves());
    for (const o of settled[0]!.outputs)
      for (const x of [o.fill, o.residual])
        if (x !== 0n) assert.ok(l.has(x), "every output is in the tree");
    const [log] = (
      await logsOf(provider, TD, [
        TICKETS.getEvent("CallSettled")!.topicHash,
        abi.encode(["uint256"], [id]),
      ])
    ).slice(-1);
    const [perSlot] = abi.decode(["bytes[]"], TICKETS.parseLog(log!)!.args.notes) as unknown as [
      string[],
    ];
    const list = ((await T.getFunction("orderList")(id)) as string[]).map(BigInt);
    return { id, hedge: hedged[0]!, settled: settled[0]!, perSlot, list, leaves: [...l] };
  }

  return {
    provider,
    abi,
    POOL,
    TD,
    DESK,
    USDC,
    send,
    fromWallet,
    operator,
    operatorPq,
    now,
    warp,
    prove,
    prices,
    desk,
    book,
    T,
    balance,
    pay,
    k,
    tree,
    leaves,
    deliver,
    wallet,
    runCall,
    szi: () => szi,
  };
}
