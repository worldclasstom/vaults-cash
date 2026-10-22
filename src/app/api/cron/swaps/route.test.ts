import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const indexAllChains = vi.fn();
vi.mock("@/lib/swapIndex", () => ({ indexAllChains: (...a: unknown[]) => indexAllChains(...a) }));

const { GET } = await import("./route");
const req = (auth?: string) => new NextRequest("http://localhost/api/cron/swaps", { headers: auth ? { authorization: auth } : {} });

afterEach(() => {
  indexAllChains.mockReset();
  delete process.env.CRON_SECRET;
});

describe("GET /api/cron/swaps", () => {
  it("answers 200 when every chain advanced", async () => {
    indexAllChains.mockResolvedValue([
      { chainId: 8453, from: 1n, to: 10n, inserted: 3, done: true },
      { chainId: 4663, from: 5n, to: 50n, inserted: 0, done: false },
    ]);
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { chainId: 8453, from: "1", to: "10", inserted: 3, done: true },
      { chainId: 4663, from: "5", to: "50", inserted: 0, done: false },
    ]);
  });

  it("answers 500 and names the chain when a run recorded an error", async () => {
    indexAllChains.mockResolvedValue([
      { chainId: 8453, from: 1n, to: 0n, inserted: 0, done: false, error: 'Size of bytes "0x6c56…" (bytes20) does not match expected size (bytes32).' },
      { chainId: 4663, from: 5n, to: 50n, inserted: 2, done: true },
    ]);
    const res = await GET(req());
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body[0].error).toMatch(/bytes20/);
    expect(body[1].error).toBeUndefined();
  });

  it("refuses calls without the cron secret when one is set", async () => {
    process.env.CRON_SECRET = "s3cret";
    expect((await GET(req())).status).toBe(401);
    expect((await GET(req("Bearer wrong"))).status).toBe(401);
    expect(indexAllChains).not.toHaveBeenCalled();
    indexAllChains.mockResolvedValue([]);
    expect((await GET(req("Bearer s3cret"))).status).toBe(200);
  });
});
