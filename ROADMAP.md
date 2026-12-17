# Roadmap

_Rewritten 2026-09-24. Earlier versions described the Robinhood-only build;
that history is in docs/DECISIONS.md._

## Now

- **Robinhood Chain end-to-end test**: fund the smart wallet with USDG plus
  a sliver of ETH on 4663, deposit into ETH/USDG, confirm the position,
  withdraw. Proves the Alchemy bundler, user-paid gas, the USDG path and the
  referral split on the second chain. Whether Privy's funding modal routes
  USDG to Robinhood Chain is part of the test.
- **Privy ticket**: Apple Pay does not render inside Stripe's Link sheet on
  Safari/iPhone even though Privy passes `applePay: "auto"`.
- **Docs pass** (done 2026-09-24) and repo public under MIT.

## Next

- **Swap index — SHIPPED 2026-09-26.** `/api/cron/swaps` every hour (five minutes until 2026-12-17)
  writes every listed pool's Swap events to Neon (eight days, one cursor per
  chain); the activity engine reads the index and fetches only the tail.
- **Targets — v1 SHIPPED 2026-09-26.** Fourth tab. Sell ladders (up) and
  buy ladders (down), 2–8 equal rungs between today's price and the target,
  each rung a single-sided v4 position minted in one transaction; live
  ladder view (waiting / live / done rungs, price line, fees per rung);
  Cash out, Keep the asset (buy ladders), Collect fees, all through the
  same batch engine; 8% performance fee on trading fees earned, taken at
  collect/close with the referrer split; Portfolio hides rungs; MCP
  position tools refuse them. Keeper `/api/cron/targets` marks targets
  hit/expired and, for ladders registered with the `LadderCloser`
  contract, closes them from a gas-only keeper account (no signer, no
  permission). Contract built + fork-tested 2026-09-26; deploy + Blockscout
  verification next, then a small audit/bounty before marketing it hard.
  Next: notifications ("Rung 4 sold for $50.9 · +$1.40"), stickers you
  earn, rung-weight presets on Set a target (even / toward the target /
  away from it; the contract already takes any per-rung size, only the
  plan builder splits evenly today).
- **iPhone app** (mobile/): Expo + Privy, sharing the web lib. Scaffolded
  2026-09-26 with Pools (live), Portfolio, Account (Apple/Google/email login)
  and a Coming-soon Targets tab; bundles clean. Blocked on: Xcode on the Mac,
  a Privy app client id, Apple Developer organization enrollment. Then:
  deposit/withdraw sheets, targets, share, fonts, icons, TestFlight.
- **Leverage loop** (Aave/Morpho): supply ETH → borrow USDC → LP,
  atomically; LTV cap ~40–50%, live health factor, one-tap unwind.
- **Managed "pick an outcome" layer** over the pools (MaxFi-style UX
  without the pooled-vault custody).
- **iOS app**: Expo + `@privy-io/expo`; `src/lib/*` is React-free and the
  `/api/agent/*` routes double as the mobile backend. Monorepo split
  (`packages/core`, `apps/web`, `apps/ios`) when this starts.
- **Stats fallback** for pools GeckoTerminal does not index.

## Later / shelved

- **The Vault (Rialto propAMM)** and the **1inch Aqua pilot** — research and
  an undeployed contract kept in `contracts/` and `docs/`. Not planned.
- v4 hooks for custom curves — only if Uniswap-side flow capture ever matters.

## Legal & compliance (2026-09-28)
- /terms and /privacy shipped (operator Prosperity Labs, LLC; Oklahoma law;
  AAA arbitration with 30-day opt-out; contact support@prosperitylabs.co,
  scraper-safe). Counsel review before App Store submission and before
  marketing Targets.
- Contact form (bot-safe) once the email sender (Resend) exists; then
  replace the mailto with /contact everywhere.
- Decide the tokenized-stock eligibility question: the US geo-gate for
  Robinhood stock markets was removed when Base went crypto-only, and the
  stock markets came back with multichain. Terms now put eligibility on the
  user; counsel should say whether the gate must return.
