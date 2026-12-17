import { NextResponse, type NextRequest } from "next/server";
import { indexAllChains } from "@/lib/swapIndex";

export const maxDuration = 60;

/**
 * Advances the swap index (see lib/swapIndex.ts). Hit by Vercel cron every
 * hour (hourly, not faster: Neon only sleeps after five idle minutes, so a
 * five-minute cron bills the database around the clock). When CRON_SECRET is set, only calls carrying it run; without
 * it the route is still safe to expose: idempotent, work-bounded, and it
 * writes only what the chain says.
 *
 * A run where any chain failed answers 500 (with the per-chain detail) so the
 * failure shows up in Vercel's cron status instead of hiding behind a 200.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const runs = await indexAllChains();
    const failed = runs.some((r) => r.error);
    // one line per run so progress (or a stall) is readable in the cron logs
    console.log("cron/swaps", runs.map((r) => `${r.chainId}:${r.from}-${r.to} +${r.inserted}${r.done ? " done" : ""}${r.error ? " ERROR" : ""}`).join(" | "));
    return NextResponse.json(
      runs.map((r) => ({ chainId: r.chainId, from: r.from.toString(), to: r.to.toString(), inserted: r.inserted, done: r.done, ...(r.error ? { error: r.error } : {}) })),
      { status: failed ? 500 : 200, headers: { "cache-control": "no-store" } },
    );
  } catch (e) {
    // never echo provider errors: they can carry RPC URLs with keys
    console.error("cron/swaps", (e as Error).message);
    return NextResponse.json({ error: "index run failed" }, { status: 500 });
  }
}
