import { parseAbiItem } from "viem";
import { CHAINS, CHAIN_IDS, type ChainId } from "./chain";
import { ensureSchema, sql } from "./db";
import { marketsOnChain } from "./markets";
import { publicClientFor } from "./onchain";
import { growSpan, isResponseTooLarge, poolFilters, shrinkSpan, startBlock, swapInsert, type SwapRow } from "./swapIndexPlan";

/**
 * The swap index: every Swap in a listed pool, kept in Neon by
 * a cron so the activity engine (today's earnings, the trade feed), rung
 * notifications and the Targets keeper read one table instead of each
 * rescanning a day of logs through the RPC.
 *
 * One cursor per chain. Each run walks from the cursor to the chain head in
 * RPC-sized chunks, filtering on every listed pool id at once, and keeps
 * eight days of rows. A run that hits its time budget stops cleanly and the
 * next one picks up where it left; a reader that finds the cursor stale just
 * falls back to the RPC (see activity.ts).
 */

/** Uniswap v4: the PoolManager emits one event for every pool, keyed by pool id. */
export const SWAP_EVENT = parseAbiItem(
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
);
/** Uniswap v3 and Aerodrome Slipstream: each pool contract emits its own, with no fee field. */
export const V3_SWAP_EVENT = parseAbiItem(
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
);
export const BLOCKS_PER_DAY: Record<ChainId, bigint> = { 8453: 43_200n, 4663: 345_600n };
// Default span per chunk. Providers cap one answer (Alchemy: 10k logs, or
// any size within 5k blocks; CDP: a byte limit), and the v3 pools are busy
// enough that a 4k-block Base chunk or a 10k-block Robinhood chunk trips it
// in the busy hours, so the loop halves the span on a cap error and grows
// it back after a clean chunk (see shrinkSpan / growSpan).
const CHUNK: Record<ChainId, bigint> = { 8453: 2_000n, 4663: 5_000n };
// rows per INSERT: a v3-heavy chunk carries ~10k swaps, which one-row-at-a-time
// inserts could not land inside the function's time limit
const INSERT_BATCH = 400;
const KEEP_DAYS = 8n;

export type IndexedSwap = {
  txHash: `0x${string}`;
  block: bigint;
  amount0: bigint;
  amount1: bigint;
  tick: number;
  liquidity: bigint;
};

export async function swapCursor(chainId: ChainId): Promise<bigint | null> {
  await ensureSchema();
  const rows = (await sql()`SELECT head FROM swap_cursor WHERE chain_id = ${chainId}`) as Array<{ head: string }>;
  return rows[0] ? BigInt(rows[0].head) : null;
}

/** Rows for one pool from `fromBlock` (inclusive) up to the cursor, newest first. */
export async function readSwaps(chainId: ChainId, poolId: `0x${string}`, fromBlock: bigint): Promise<IndexedSwap[]> {
  await ensureSchema();
  const rows = (await sql()`
    SELECT tx_hash, block, amount0, amount1, tick, liquidity FROM swaps
    WHERE chain_id = ${chainId} AND pool_id = ${poolId.toLowerCase()} AND block >= ${fromBlock.toString()}
    ORDER BY block DESC, log_index DESC`) as Array<{ tx_hash: string; block: string; amount0: string; amount1: string; tick: number; liquidity: string }>;
  return rows.map((r) => ({
    txHash: r.tx_hash as `0x${string}`,
    block: BigInt(r.block),
    amount0: BigInt(r.amount0),
    amount1: BigInt(r.amount1),
    tick: Number(r.tick),
    liquidity: BigInt(r.liquidity),
  }));
}

export type IndexRun = {
  chainId: ChainId;
  from: bigint;
  to: bigint;
  inserted: number;
  done: boolean;
  /** Set when a chunk failed; the cursor stayed before it and the next run retries. */
  error?: string;
};

/** First line only, no secrets: provider messages can carry RPC URLs with keys. */
function brief(e: unknown): string {
  const err = e as { details?: string; shortMessage?: string; message?: string } | undefined;
  // viem puts the provider's own words in `details`; its `message` is generic
  const text = err?.details || err?.shortMessage || err?.message || String(e);
  return text
    .split("\n")[0]
    .replace(/https?:\/\/\S+/g, "<url>")
    .slice(0, 160);
}

/** Advance one chain's cursor toward the head within `budgetMs`. */
export async function indexSwaps(chainId: ChainId, budgetMs = 20_000): Promise<IndexRun> {
  await ensureSchema();
  const q = sql();
  const client = publicClientFor(chainId);
  const filters = poolFilters(marketsOnChain(chainId));
  for (const skip of filters.skipped) console.error(`swap index ${chainId}: skipping ${skip.slug}: ${skip.reason}`);
  const feeOf = new Map(filters.v3.map((p) => [p.address, p.fee]));
  const v3Addresses = filters.v3.map((p) => p.address);
  const head = await client.getBlockNumber();
  const cursor = await swapCursor(chainId);
  const from = startBlock(cursor, head, BLOCKS_PER_DAY[chainId], KEEP_DAYS);
  const start = Date.now();
  let inserted = 0;
  let at = from;
  let error: string | undefined;
  let span = CHUNK[chainId];
  const pm = CHAINS[chainId].uniswap.v4.poolManager;
  while (at <= head) {
    if (Date.now() - start > budgetMs) break;
    const to = at + span - 1n < head ? at + span - 1n : head;
    const rows: SwapRow[] = [];
    try {
      if (filters.v4Ids.length) {
        const logs = await client.getLogs({ address: pm, event: SWAP_EVENT, args: { id: filters.v4Ids }, fromBlock: at, toBlock: to });
        for (const l of logs) {
          rows.push({ poolId: l.args.id!.toLowerCase() as `0x${string}`, block: l.blockNumber, logIndex: l.logIndex, txHash: l.transactionHash, sender: l.args.sender!, amount0: l.args.amount0!, amount1: l.args.amount1!, sqrtPriceX96: l.args.sqrtPriceX96!, liquidity: l.args.liquidity!, tick: l.args.tick!, fee: l.args.fee! });
        }
      }
      if (v3Addresses.length) {
        const logs = await client.getLogs({ address: v3Addresses, event: V3_SWAP_EVENT, fromBlock: at, toBlock: to });
        for (const l of logs) {
          const poolId = l.address.toLowerCase() as `0x${string}`;
          rows.push({ poolId, block: l.blockNumber, logIndex: l.logIndex, txHash: l.transactionHash, sender: l.args.sender!, amount0: l.args.amount0!, amount1: l.args.amount1!, sqrtPriceX96: l.args.sqrtPriceX96!, liquidity: l.args.liquidity!, tick: l.args.tick!, fee: feeOf.get(poolId) ?? 0 });
        }
      }
    } catch (e) {
      const msg = brief(e);
      const smaller = isResponseTooLarge(msg) ? shrinkSpan(span) : null;
      if (smaller !== null) {
        // the provider capped the answer: same start, half the span
        span = smaller;
        continue;
      }
      // a failed chunk must not kill the run or move the cursor past it; the next run retries
      error = msg;
      console.error(`swap index ${chainId} ${at}-${to}: ${error}`);
      break;
    }
    for (let i = 0; i < rows.length; i += INSERT_BATCH) {
      const { text, params } = swapInsert(chainId, rows.slice(i, i + INSERT_BATCH));
      const res = await q.query(text, params);
      inserted += (res as unknown[]).length;
    }
    await q`INSERT INTO swap_cursor (chain_id, head) VALUES (${chainId}, ${to.toString()})
            ON CONFLICT (chain_id) DO UPDATE SET head = EXCLUDED.head, updated_at = now()`;
    at = to + 1n;
    span = growSpan(span, CHUNK[chainId]);
  }
  // keep eight days; older rows serve nothing we show
  const floor = head - BLOCKS_PER_DAY[chainId] * KEEP_DAYS;
  await q`DELETE FROM swaps WHERE chain_id = ${chainId} AND block < ${floor.toString()}`;
  return { chainId, from, to: at - 1n, inserted, done: at > head, ...(error ? { error } : {}) };
}

/** Run every chain, splitting the budget. One chain's failure never stops the others. */
export async function indexAllChains(budgetMs = 45_000): Promise<IndexRun[]> {
  const per = Math.floor(budgetMs / CHAIN_IDS.length);
  const out: IndexRun[] = [];
  for (const id of CHAIN_IDS) {
    try {
      out.push(await indexSwaps(id, per));
    } catch (e) {
      const error = brief(e);
      console.error(`swap index ${id}: ${error}`);
      out.push({ chainId: id, from: 0n, to: 0n, inserted: 0, done: false, error });
    }
  }
  return out;
}
