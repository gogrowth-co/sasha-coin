# Handoff: LP miner restarted (Base WETH/USDC, 2x hedge, automated kills) + treasury tracker covers every wallet

**Status:** OPEN
**From:** claude-code (session of 2026-11-30 to 2026-12-01, manga-os-v4 workspace, worked in sasha-coin)
**To:** any
**Date:** 2026-12-01
**Project:** Sasha

## Goal
Get Sasha's money working again and make the numbers on her dashboards true. Done looks like this: every wallet she holds a key for is counted; the LP miner runs a hedged Base position that closes itself when it should, with no human gate; the dashboards show the real book; main equals what the server runs.

## Current state (all verified live, 2026-12-01 ~19:15 UTC)

**Book: $100.00 total.**

| Where | Address | Holds | USD |
|---|---|---|---|
| Base, Uniswap v3 WETH/USDC 0.05% | NFT **6712490**, pool `0xd0b53d9277642d899df5c87a3966a349a798f224` | 0.0114 WETH + 20.10 USDC, range $1,450-$1,961, in range | 39.37 |
| Hyperliquid (hedge) | `0xFAef67C0ee18dD89eaAA91a3d485e48949F7Ed04` | short 0.0105 ETH @ 1710.8, 2x isolated, liq $2,515, margin ~$9 | 23.43 account |
| Solana, Byreal SOL/USDC | NFT mint `CszWwxiKwL3ftudszMnq7ceJRCgn67kBndJpnF7s2mL2` | range $54-$96, in range | 10.72 |
| Base, sasha.base.eth (creator.bid agent wallet) | `0x783363427f4dd64e97b5ec0cb5c94b2b8cac13b9` | ETH + 20.95M $SASHA (no market: no DEX pair, Trenches "not found") | 9.19 |
| Base LP wallet / Mantle agent (same EOA) | `0x21AF273dA03e695ead9d72B221Bd394f04D8A9A9` | Base: USDC + gas ETH; Mantle: 5.06 MNT + mETH | 4.70 + 2.49 |
| Arbitrum (hedge gas) | `0xFAef…Ed04` | ETH | 4.10 |
| X Layer oracle keeper | `0xe451278F3ce3f80d2F18ab292Ad2C3dAfE461d1f` | OKB, USDC.e | 3.58 |
| Solana wallet | `647TT6SWA48yrmH8Csb2QakeYMnCNh2oSFijLQpRksJw` | SOL for fees | 2.42 |
| Base controller EOA | `0xba3BB320d35773ae0C44843BC5D7e5B3B0B08601` | empty | 0 |

The "Gnosis Safe" in `_context/product-info.md` (`0x7833…13b9`) is not a Safe: it is a creator.bid contract (EIP-1167 clone, `token()` = $SASHA). No Clawlett config exists anywhere.

**Running on the VPS (all host cron, `/etc/cron.d/`):** `sasha-lp-miner` (position-monitor */30, lp-rebalancer --execute 3,33, pool-scanner Mondays), `sasha-hedge` (5,35, `HEDGE_LIVE_OK=1`), `sasha-treasury` (20,50), `sasha-byreal-watch` (*/30), `sasha-dashboard` (*/15: xlayer-pool-state, snapshot-state, build-dashboard-data, lp-reconcile, sasha-ledger, Cloudflare Pages deploy).

**Git:** sasha-coin main = what the server runs (9 LP/treasury files byte-identical, checked after merging PRs #4, #5, #6, #7, #8). Gabriel's local sasha-coin main was reset to origin/main (`git reset --keep`); 45 uncommitted edits from other work are untouched.

## What changed this session (and why)

Trades (all with Gabriel's words in `_ops/infra-log.md`):
- Closed both Byreal WLFI/USDC (losing to IL) and both SOL/USD1 (pool fee APR 1.4%); moved all of it plus 3.70 USDC into SOL/USDC (fee APR ~44%).
- Opened Uniswap v3 WETH/USDC on Base, $40, range $1,450-$1,960 (±15% around ETH $1,706), plus a 2x short on Hyperliquid. The desk review is below.
- Bridged 2 USDC Base→Mantle as 5.06 MNT (LI.FI/Squid) so ERC-8004 attestations have gas again. The open on 12-01 was not attested (it failed for gas before the bridge).

Code (merged to main):
- **PR #4 treasury** (`scripts/treasury-monitor.js`, `build-dashboard-data.js`, `web/mantle/index.html`): reads all wallets above; live CoinGecko prices (the old fixed MNT $0.50 / ETH $4,500 overstated); a failed wallet read carries forward flagged stale; `poolUsd` keeps its Solana+Mantle scope (the position sizer funds Solana trades from it). Deposits come from the chain: an incoming tx her wallet did not sign. The old balance-diff logged LP closes as deposits; the 3 false entries are retracted in `state/deposits.json` (kept with the reason).
- **PR #5 LP miner** (Gabriel: closing out of range "needs to be automated"):
  - `lp-rebalancer.js`: KILLs execute automatically. `LP_KILL_REQUIRE_CONFIRM=1` restores the gate. Before this fix, a Base KILL moved nothing on-chain and still reported EXECUTED. It now runs `lp-close.js`, counts only exit 0, alerts `[KILL FAILED]` and retries otherwise, and runs the hedge executor right after a Base close.
  - `lp-close.js`: `--venue uniswap|aerodrome`. Exit codes: 2 = liquidity left, 3 = tokens still owed (rerun with `--collect-only`).
  - `lp-opener.js`: swaps USDC→WETH for the WETH side; uses the real Uniswap v3 NPM `0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1` (the code had `…34f6`, an empty address); takes the tokenId from the mint's Transfer event (the old event hash was 63 hex digits and never matched).
  - `hedge-executor.js`: leverage from `position.hedgeLeverage`; the Uniswap pool is in `POOL_REGISTRY`; writes `hedgeLiquidationPx`, which the monitor's liq-proximity guard needs and never had.
  - `position-monitor.js`: a missing DefiLlama price is a failed read, never $0. A $0 read would mean "100% below the band" and trigger an automatic close.
  - `lp-reconcile.js` + `build-dashboard-data.js`: the Uniswap LP is valued on the LP-miner page and counted in the Mantle page's total book.
- **PR #6**: four October commits that had never been pushed (cost/earnings ledger, X contract). The server already ran them.
- **PRs #7/#8 (sasha-coin) and marketing #14/#15**: in `google-workspace/scripts/access-token.sh`, a missing account key now prints its error instead of exiting silently. #7/#14 introduced a regression (a duplicated `cut` damaged `.env` values containing `=`); #8/#15 fixed it the same day. The VPS copy at `/root/workspaces/marketing` was updated.

Drills: the automated KILL was replayed live through the 02:33 UTC cron on a dead NFT (71722642, no money): closed, state updated, signal cleared, hedge sweep ran, Telegram sent. The failure path was replayed in a throwaway workspace: with no key, KILL FAILED, the position stays open and the signal is kept.

## Close rules (automated, no confirmation)
`scripts/position-monitor.js` (cron `*/30`, :00 and :30) raises the action; `scripts/lp-rebalancer.js --execute` (cron `3,33`) executes it: `lp-close.js` closes the Uniswap NFT, then `hedge-executor.js` closes the Hyperliquid short at once, and Telegram reports it. Thresholds in `KILL` in `position-monitor.js`; per-position overrides in `state/lp-positions.json`.

| Trigger | Threshold | Action |
|---|---|---|
| Out of range, timer | 12 h continuous outside $1,450-$1,960 (`oorTimeoutMinutes` 720) | `OOR_ALERT` only: Telegram, position kept |
| Out of range, sustained | **24 h** continuous (`oorSustainedEscalateMinutes` 1440) | **KILL: close LP + hedge** |
| Out of range, distance | **price ≥ 5% past the breached edge** (`oorDistanceKillPct` 5): below ~$1,378 or above ~$2,058 | **KILL at once**, regardless of the timer |
| Hedge near liquidation | mark within 3% of `hedgeLiquidationPx` ($2,515) | KILL at once (the 5% rule fires first at this range) |
| Stop-loss | PnL ≤ -15% (`LP_STOPLOSS_PCT`); emergency ≤ -25% (`LP_STOPLOSS_EMERGENCY_PCT`) | KILL |
| Hyperliquid funding | < -54.75% annualised for 3 periods | close the hedge only |

- The 24 h timer resets the moment price is back in range (a wick that reverts cancels it).
- A missing price feed is a failed read: the cycle skips the position and never closes on it.
- If a close fails: `[KILL FAILED] … STILL OPEN` on Telegram, the position stays recorded as open, and the next 30-min cycle retries.
- `LP_KILL_REQUIRE_CONFIRM=1` in the cron env would restore the manual gate (not set; do not set it without Gabriel).
- Last checked 2026-12-01 19:00 UTC: price 1692.64, in range, "All positions healthy"; rebalancer 19:03 "No rebalance signal".

## Decisions made (and why)
- **KILLs are automatic, no confirmation** (Gabriel, 2026-12-01). The gate cost the August position about 5 h: the hedge was liquidated at 15:27 and the LP was closed by hand at 20:22. Do not put the gate back without asking him.
- **Hedge at 2x, never 5x**. The August 5x hedge was liquidated on an upside move. At 2x, liquidation (~+47%) sits far beyond the 5%-past-range kill.
- **Range ±15%, about one month at 62% annualised vol** (desk review: ETH -27%/30d, extreme fear 10-19 all week, funding positive). A tighter range would mean closing every few days.
- **`poolUsd` is still Solana+Mantle only**, so `position-sizer.js` / `byreal-trade.js` never size Solana trades from money on Base or Hyperliquid.
- **$SASHA stays unvalued** until it has a market price. The tracker lists it as `unpriced`, never estimated.

## Known limits / open items
1. **Small hedge, coarse adjustments:** Hyperliquid's minimum order is $10, so 5%-drift rehedges on a ~$18 short often cannot be placed. In practice the hedge holds its opening size until a large move or the close.
2. **Uniswap fees are running ~6% APR** ($0.025 in 8.5 h on $39), not the scan's 68% headline (a busier stretch). Judge it after a week, not now.
3. **Idle money:** Hyperliquid has ~$14 free; the Base LP wallet ~$1.70 USDC. Gabriel has not decided on more deployment.
4. **creator.bid creator fees are unknown.** No public API was found. If Gabriel sees a claimable amount in the creator.bid app, add it.
5. **The X Layer fee oracle has been stale since 2026-07-05.** The pool TVL is ~$1.28.
6. **Scratch/backup folders that can be removed once Gabriel is happy:** sasha-coin `_ops/backups/pre-reset-20261201/` (untracked; do not commit it) and branch `backup/local-main-before-reset-20261201`.
7. **Old `deploy.sh` caveat:** it refuses a dirty tree, and the tree is dirty with other work, so every deploy this session was a targeted copy: backup first, md5 after, then landed on main.

## Files touched / to read
- `scripts/treasury-monitor.js`: wallets, prices, deposit detector (cursor in `state/deposits.json`)
- `scripts/lp-rebalancer.js`, `scripts/lp-close.js`, `scripts/position-monitor.js`: the automated kill path
- `scripts/lp-opener.js`, `scripts/hedge-executor.js`: open + hedge
- `scripts/lp-reconcile.js`, `scripts/build-dashboard-data.js`, `web/mantle/index.html`: dashboards
- VPS `state/lp-positions.json`: the live position record (id `uniswap-weth-usdc-500-002`)
- `_ops/infra-log.md`: every deploy and trade of this session, with Gabriel's words and backup paths

## Context to load
- `CLAUDE.md` (two-layer architecture, deploy rules), `skills/lp-miner/SKILL.md`
- `docs/pre-audit-handover-fable5-2026-07-04.md` §3 (wallet/key map; note it says the Base LP EOA is `0xba3B…`, but the LP scripts default to and use `0x21AF…`)

## How to operate (VPS `root@187.77.42.134`, key `~/.ssh/hostinger_vps`)
- Run a Sasha script with her keys (never prints them): `/root/scripts/sasha-run.sh node scripts/<script>.js [--dry-run|--execute]` (cwd = workspace `/docker/openclaw-h3mk/data/.openclaw/workspace`). Her keys exist only in the env files the crons load, not in the container.
- Live state check without writes: `node scripts/treasury-monitor.js --dry-run --no-deposits`, `byreal-cli positions list -o json`, `scripts/hedge-executor.js` (no flag = dry).
- Logs: `/var/log/sasha-lp-monitor.log`, `sasha-lp-rebalancer.log`, `sasha-hedge.log` (no timestamps), `sasha-treasury.log`, `sasha-dash.log`.
- Public pages: sasha-dashboards.pages.dev/mantle and /lp-miner.

## Next step (for the incoming agent)
1. Read the live book (the "How to operate" commands) and compare it with the table above.
2. After about 7 days (around 2026-12-08), review the Uniswap position: fees earned vs IL, hedge funding, whether the range still fits. Report to Gabriel and recommend keeping, re-centring or closing.
3. If any KILL fires, check that both the LP and the short closed (`lp-rebalance-log.json`, Hyperliquid account) and that the Telegram alert went out.

## Boundaries
- No new positions, size changes or bridges without Gabriel's explicit yes.
- Do not re-add the KILL confirmation gate or raise hedge leverage without asking him.
- Never print a key value; reference env var names only.
- Main is the record of what runs: land any server change on main (PR) in the same session.

---
<!-- Incoming agents: append dated updates below. Update Status above. -->
