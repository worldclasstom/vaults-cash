import { isAddress, isHash } from "viem";
import type { Venue } from "./chain";

/**
 * The pure part of the swap indexer: which log filter each listed pool
 * belongs to, and where a run starts. Kept free of RPC and database imports
 * so it can be tested on its own.
 *
 * Uniswap v4 pools are not contracts: the PoolManager emits every Swap and
 * the pool is the bytes32 `id` topic. Uniswap v3 and Aerodrome pools are
 * contracts, each emitting its own Swap, and the pool is the log's address.
 * A 20-byte address therefore must never reach the v4 `id` filter (viem
 * rejects the whole filter: "bytes20 does not match expected size bytes32")
 * and a 32-byte id is meaningless as an address.
 */

export type MarketLike = { slug: string; venue: Venue; pool: { poolId: `0x${string}`; fee: number } };

export type PoolFilters = {
  /** bytes32 pool ids for the PoolManager's Swap `id` topic. */
  v4Ids: `0x${string}`[];
  /** v3-style pool contracts and the fee each charges (the v3 Swap event carries none). */
  v3: Array<{ address: `0x${string}`; fee: number }>;
  /** Markets whose pool id has the wrong shape for their venue; skipped, never padded. */
  skipped: Array<{ slug: string; reason: string }>;
};

export function poolFilters(markets: readonly MarketLike[]): PoolFilters {
  const out: PoolFilters = { v4Ids: [], v3: [], skipped: [] };
  const seenV4 = new Set<string>();
  const seenV3 = new Set<string>();
  for (const m of markets) {
    const id = m.pool.poolId.toLowerCase() as `0x${string}`;
    if (m.venue === "uniswap-v4") {
      if (!isHash(id)) {
        out.skipped.push({ slug: m.slug, reason: `v4 pool id ${id} is not bytes32` });
        continue;
      }
      if (!seenV4.has(id)) {
        seenV4.add(id);
        out.v4Ids.push(id);
      }
    } else {
      if (!isAddress(id)) {
        out.skipped.push({ slug: m.slug, reason: `${m.venue} pool ${id} is not an address` });
        continue;
      }
      if (!seenV3.has(id)) {
        seenV3.add(id);
        out.v3.push({ address: id, fee: m.pool.fee });
      }
    }
  }
  return out;
}

/**
 * Where a run starts. A fresh chain starts one day back. A cursor that fell
 * further behind than the retention window (a stalled cron, a long outage)
 * resumes at the retention floor instead of grinding through blocks whose
 * rows would be deleted the moment they landed; readers only ever look
 * inside that window, so nothing they can see is skipped.
 */
export function startBlock(cursor: bigint | null, head: bigint, blocksPerDay: bigint, keepDays: bigint): bigint {
  if (cursor === null) return head - blocksPerDay;
  const floor = head - blocksPerDay * keepDays;
  return cursor + 1n > floor ? cursor + 1n : floor;
}

export type SwapRow = {
  poolId: `0x${string}`;
  block: bigint;
  logIndex: number;
  txHash: `0x${string}`;
  sender: `0x${string}`;
  amount0: bigint;
  amount1: bigint;
  sqrtPriceX96: bigint;
  liquidity: bigint;
  tick: number;
  fee: number;
};

export const SWAP_COLUMNS = ["chain_id", "pool_id", "block", "log_index", "tx_hash", "sender", "amount0", "amount1", "sqrt_price", "liquidity", "tick", "fee"] as const;

/** One multi-row INSERT for a batch of swaps: `$1..$n` placeholders in column order, duplicates ignored. */
export function swapInsert(chainId: number, rows: readonly SwapRow[]): { text: string; params: Array<string | number> } {
  const params: Array<string | number> = [];
  const values = rows
    .map((r) => {
      const base = params.length;
      params.push(chainId, r.poolId, r.block.toString(), r.logIndex, r.txHash, r.sender.toLowerCase(), r.amount0.toString(), r.amount1.toString(), r.sqrtPriceX96.toString(), r.liquidity.toString(), r.tick, r.fee);
      return `(${SWAP_COLUMNS.map((_, k) => `$${base + k + 1}`).join(",")})`;
    })
    .join(",");
  return {
    text: `INSERT INTO swaps (${SWAP_COLUMNS.join(", ")}) VALUES ${values} ON CONFLICT (chain_id, tx_hash, log_index) DO NOTHING RETURNING 1`,
    params,
  };
}
