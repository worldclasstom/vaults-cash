import { describe, expect, it } from "vitest";
import { encodeEventTopics, parseAbiItem } from "viem";
import { marketsOnChain } from "./markets";
import { growSpan, isResponseTooLarge, MIN_SPAN, poolFilters, shrinkSpan, startBlock, swapInsert, type MarketLike, type SwapRow } from "./swapIndexPlan";

const V4_SWAP = parseAbiItem(
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
);
const ID_A = "0x96d4b53a38337a5733179751781178a2613306063c511b78cd02684739288c0a" as const;
const ID_B = "0x8517f8071ae5b831b738052f12125e8e3d6c158b78728aa44ce3b25e5104d32e" as const;
const ADDR_A = "0x6c561b446416e1a00e8e93e221854d6ea4171372" as const; // the Base v3 pool from the production error
const ADDR_B = "0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca" as const; // the Robinhood v3 pool from the production error

const m = (slug: string, venue: MarketLike["venue"], poolId: `0x${string}`, fee = 500): MarketLike => ({ slug, venue, pool: { poolId, fee } });

describe("poolFilters", () => {
  it("sends v4 pool ids to the bytes32 filter and v3/Aerodrome addresses to the address filter", () => {
    const f = poolFilters([m("a", "uniswap-v4", ID_A), m("b", "uniswap-v3", ADDR_A, 100), m("c", "aerodrome", ADDR_B, 3000), m("d", "uniswap-v4", ID_B)]);
    expect(f.v4Ids).toEqual([ID_A, ID_B]);
    expect(f.v3).toEqual([
      { address: ADDR_A, fee: 100 },
      { address: ADDR_B, fee: 3000 },
    ]);
    expect(f.skipped).toEqual([]);
  });

  it("never lets a 20-byte address into the v4 filter, and never pads it", () => {
    const f = poolFilters([m("bad-v4", "uniswap-v4", ADDR_A), m("ok", "uniswap-v4", ID_A)]);
    expect(f.v4Ids).toEqual([ID_A]);
    expect(f.v3).toEqual([]);
    expect(f.skipped).toHaveLength(1);
    expect(f.skipped[0].slug).toBe("bad-v4");
    for (const id of f.v4Ids) expect(id).toHaveLength(66);
  });

  it("skips a v3-style market whose pool id is not an address", () => {
    const f = poolFilters([m("bad-v3", "uniswap-v3", ID_A), m("ok", "aerodrome", ADDR_B)]);
    expect(f.v3).toEqual([{ address: ADDR_B, fee: 500 }]);
    expect(f.skipped.map((s) => s.slug)).toEqual(["bad-v3"]);
  });

  it("lower-cases and de-duplicates", () => {
    const f = poolFilters([m("a", "uniswap-v4", ID_A.toUpperCase().replace("0X", "0x") as `0x${string}`), m("a2", "uniswap-v4", ID_A), m("b", "uniswap-v3", ADDR_A), m("b2", "uniswap-v3", ADDR_A)]);
    expect(f.v4Ids).toEqual([ID_A]);
    expect(f.v3).toHaveLength(1);
  });

  it("regression: the mixed list viem rejected in production now encodes", () => {
    const mixed = [ID_A, ADDR_A];
    expect(() => encodeEventTopics({ abi: [V4_SWAP], eventName: "Swap", args: { id: mixed } })).toThrow(/bytes20.*bytes32/);
    const f = poolFilters([m("v4", "uniswap-v4", ID_A), m("v3", "uniswap-v3", ADDR_A)]);
    expect(() => encodeEventTopics({ abi: [V4_SWAP], eventName: "Swap", args: { id: f.v4Ids } })).not.toThrow();
  });

  it("the shipped registries split cleanly on both chains", () => {
    for (const chainId of [8453, 4663] as const) {
      const f = poolFilters(marketsOnChain(chainId));
      expect(f.skipped).toEqual([]);
      expect(f.v4Ids.length).toBeGreaterThan(0);
      expect(f.v3.length).toBeGreaterThan(0); // the production failure needs both kinds listed
      for (const id of f.v4Ids) expect(id).toMatch(/^0x[0-9a-f]{64}$/);
      for (const p of f.v3) expect(p.address).toMatch(/^0x[0-9a-f]{40}$/);
      expect(() => encodeEventTopics({ abi: [V4_SWAP], eventName: "Swap", args: { id: f.v4Ids } })).not.toThrow();
    }
  });
});

describe("startBlock", () => {
  const day = 43_200n;
  const head = 52_000_000n;
  it("starts one day back on a fresh chain", () => {
    expect(startBlock(null, head, day, 8n)).toBe(head - day);
  });
  it("resumes right after a recent cursor", () => {
    expect(startBlock(head - 100n, head, day, 8n)).toBe(head - 99n);
  });
  it("resumes at the retention floor after a long stall instead of replaying blocks that would be deleted", () => {
    const threeWeeksAgo = head - day * 21n;
    expect(startBlock(threeWeeksAgo, head, day, 8n)).toBe(head - day * 8n);
  });
  it("does not skip ahead when the cursor is exactly inside the window", () => {
    const edge = head - day * 8n;
    expect(startBlock(edge, head, day, 8n)).toBe(edge + 1n);
  });
});

describe("swapInsert", () => {
  const row = (i: number): SwapRow => ({
    poolId: ADDR_A,
    block: 100n + BigInt(i),
    logIndex: i,
    txHash: `0x${"ab".repeat(32)}` as `0x${string}`,
    sender: "0xABCDEF0000000000000000000000000000000001",
    amount0: -5n,
    amount1: 7n,
    sqrtPriceX96: 2n ** 96n,
    liquidity: 123n,
    tick: -42,
    fee: 500,
  });
  it("numbers placeholders across rows in column order and ignores duplicates", () => {
    const { text, params } = swapInsert(8453, [row(0), row(1), row(2)]);
    expect(params).toHaveLength(36);
    expect(text).toContain("($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12),($13,");
    expect(text).toContain("($25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36)");
    expect(text).toMatch(/ON CONFLICT \(chain_id, tx_hash, log_index\) DO NOTHING RETURNING 1$/);
    expect(params.slice(0, 12)).toEqual([8453, ADDR_A, "100", 0, `0x${"ab".repeat(32)}`, "0xabcdef0000000000000000000000000000000001", "-5", "7", (2n ** 96n).toString(), "123", -42, 500]);
    expect(params[14]).toBe("101");
  });
});

describe("adaptive chunking", () => {
  it("recognises the providers' cap messages and nothing else", () => {
    expect(isResponseTooLarge("Log response size exceeded. You can make eth_getLogs requests with up to a 5,000 block range")).toBe(true);
    expect(isResponseTooLarge("HTTP response body exceeded the size limit.")).toBe(true);
    expect(isResponseTooLarge("logs matched by query exceeds limit of 10000")).toBe(true);
    expect(isResponseTooLarge("query returned more than 10000 results")).toBe(true);
    expect(isResponseTooLarge('Size of bytes "0x6c56" (bytes20) does not match expected size (bytes32).')).toBe(false);
    expect(isResponseTooLarge("fetch failed")).toBe(false);
  });
  it("halves down to the floor, then gives up", () => {
    expect(shrinkSpan(4_000n)).toBe(2_000n);
    expect(shrinkSpan(2_000n)).toBe(1_000n);
    expect(shrinkSpan(300n)).toBe(MIN_SPAN);
    expect(shrinkSpan(MIN_SPAN)).toBeNull();
  });
  it("grows back toward the default and never past it", () => {
    expect(growSpan(500n, 4_000n)).toBe(1_000n);
    expect(growSpan(3_000n, 4_000n)).toBe(4_000n);
    expect(growSpan(4_000n, 4_000n)).toBe(4_000n);
  });
});
