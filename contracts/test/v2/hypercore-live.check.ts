// bun contracts/test/v2/hypercore-live.check.ts
// Read-only check of contracts/src/v2/HyperCore.sol against HyperEVM mainnet (chain 999): every read precompile the
// V2 contracts use answers at its address, with the input and return layout the library decodes. Run it before any
// V2 deploy on HyperEVM, and after a HyperEVM upgrade. Sends no transaction.
import assert from "node:assert/strict";
import { AbiCoder, ZeroAddress } from "ethers";

const RPC = process.env.HYPEREVM_RPC_URL ?? "https://rpc.hyperliquid.xyz/evm";
const abi = AbiCoder.defaultAbiCoder();
const BTC = 0; // perp index 0

async function rpc(method: string, params: unknown[]) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = (await r.json()) as { result?: string; error?: { message: string } };
  if (j.error || !j.result) throw new Error(`${method}: ${j.error?.message ?? "no result"}`);
  return j.result;
}
const read = (to: string, data: string) => rpc("eth_call", [{ to, data, gas: "0x1e8480" }, "latest"]);
const at = (n: number) => "0x" + n.toString(16).padStart(40, "0");

assert.equal(BigInt(await rpc("eth_chainId", [])), 999n, "HyperEVM mainnet");

const [oracle] = abi.decode(["uint64"], await read(at(0x807), abi.encode(["uint32"], [BTC])));
const [mark] = abi.decode(["uint64"], await read(at(0x806), abi.encode(["uint32"], [BTC])));
const [info] = abi.decode(["tuple(string,uint32,uint8,uint8,bool)"], await read(at(0x80a), abi.encode(["uint32"], [BTC])));
const [l1] = abi.decode(["uint64"], await read(at(0x809), "0x"));
const position = abi.decode(["tuple(int64,uint64,int64,uint32,bool)"], await read(at(0x800), abi.encode(["address", "uint16"], [ZeroAddress, BTC])));
const margin = abi.decode(["tuple(int64,uint64,uint64,int64)"], await read(at(0x80f), abi.encode(["uint32", "address"], [0, ZeroAddress])));
const [exists] = abi.decode(["bool"], await read(at(0x810), abi.encode(["address"], ["0x2222222222222222222222222222222222222222"])));

const [usdc] = abi.decode(["tuple(string,uint64[],uint64,address,address,uint8,uint8,int8)"], await read(at(0x80c), abi.encode(["uint64"], [0])));
assert.equal(usdc[0], "USDC", "HyperCore token 0 is USDC");
assert.equal(Number(usdc[6]), 8, "USDC has 8 wei decimals on HyperCore");
assert.equal(Number(usdc[7]), -2, "and 6 on HyperEVM (CoreDesk moves 100 Core wei per EVM unit)");
assert.ok(/^0x[0-9a-fA-F]{40}$/.test(usdc[4]) && usdc[4] !== ZeroAddress, "USDC is linked to a HyperEVM token");

// spot: pair 107 is HYPE (token 150) / USDC (token 0); its price in raw / 10^(8 − szDecimals of HYPE)
const [pair] = abi.decode(["tuple(string,uint64[2])"], await read(at(0x80b), abi.encode(["uint32"], [107])));
assert.equal(Number(pair[1][0]), 150, "spot info decodes: base token");
assert.equal(Number(pair[1][1]), 0, "quote token is USDC");
const [hype] = abi.decode(["tuple(string,uint64[],uint64,address,address,uint8,uint8,int8)"], await read(at(0x80c), abi.encode(["uint64"], [150])));
const [spotRaw] = abi.decode(["uint64"], await read(at(0x808), abi.encode(["uint32"], [107])));
const hypeUsd = Number(spotRaw) / 10 ** (8 - Number(hype[5]));
assert.ok(hype[0] === "HYPE" && hypeUsd > 1 && hypeUsd < 100_000, `HYPE spot price is plausible: ${hypeUsd}`);
const [spotBal] = abi.decode(["tuple(uint64,uint64,uint64)"], await read(at(0x801), abi.encode(["address", "uint64"], ["0x2222222222222222222222222222222222222222", 150])));
assert.ok(spotBal.length === 3, "spot balance decodes");

assert.equal(info[0], "BTC", "perp asset info decodes (coin)");
const szDec = Number(info[2]);
assert.ok(szDec >= 0 && szDec <= 6, "szDecimals");
const usd = Number(oracle) / 10 ** (6 - szDec);
assert.ok(usd > 1_000 && usd < 10_000_000, `BTC oracle in USD is plausible: ${usd}`);
assert.ok(Math.abs(Number(mark) - Number(oracle)) / Number(oracle) < 0.01, "mark within 1% of oracle");
assert.ok(l1 > 0n, "L1 block");
assert.ok(position.length === 1, "position decodes");
assert.ok(margin.length === 1, "margin summary decodes");
assert.equal(exists, true, "core user exists decodes");
console.log(`hypercore-live: ok. BTC oracle $${usd} (szDecimals ${szDec}), mark ${mark}, L1 block ${l1}; USDC linked to ${usdc[4]} (CoreDesk's usdc); HYPE spot $${hypeUsd}`);
