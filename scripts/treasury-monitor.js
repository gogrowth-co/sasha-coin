#!/usr/bin/env node
/**
 * treasury-monitor.js — Sasha's capital + deposit detector
 *
 * Two responsibilities, runs every 30 min via host cron:
 *   1. Snapshot the live capital pool (Solana USDC + SOL + bridged USDC) to
 *      state/capital-pool.json. position-sizer.js reads this.
 *   2. Detect new inbound TXs to Sasha's wallets and append them to
 *      state/deposits.json. On a fresh deposit, queue a "thanks for capital" tweet.
 *
 * Wallets tracked (every key in her runtime, 2026-11-30):
 *   Solana      — 647TT6SWA48yrmH8Csb2QakeYMnCNh2oSFijLQpRksJw  (Byreal LP wallet)
 *   Mantle      — 0x21AF273dA03e695ead9d72B221Bd394f04D8A9A9    (ERC-8004 agent EOA)
 *   Base        — 0x21AF…A9A9 (same key; Aerodrome LP wallet)
 *   Base        — 0x783363427f4dd64e97b5ec0cb5c94b2b8cac13b9    (sasha.base.eth, creator.bid agent wallet)
 *   Base        — 0xba3BB320d35773ae0C44843BC5D7e5B3B0B08601    (controller EOA)
 *   Arbitrum    — 0xFAef67C0ee18dD89eaAA91a3d485e48949F7Ed04    (hedge wallet gas)
 *   Hyperliquid — 0xFAef…Ed04 (hedge margin account)
 *   X Layer     — 0xe451278F3ce3f80d2F18ab292Ad2C3dAfE461d1f    (oracle keeper)
 * Byreal LP positions are not here: build-dashboard-data.js adds them as deployedUsd.
 *
 * The capital pool definition:
 *   pool_usd = total_usd_value - GAS_RESERVE_USD
 *   total_usd_value = USDC + SOL × price(SOL) + (USDT, USDS, etc.)
 *
 * Gas reserve: kept aside for ~50 swap signatures × estimated gas. Default $5.
 *
 * Usage:
 *   node scripts/treasury-monitor.js                    # snapshot + check deposits
 *   node scripts/treasury-monitor.js --dry-run          # print, no writes
 *   node scripts/treasury-monitor.js --no-deposits      # skip deposit check
 *
 * Sasha Coin — Mantle Turing Test Hackathon 2026
 */

import { execSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import https from 'https'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WORKSPACE = process.env.OPENCLAW_WORKSPACE || path.resolve(__dirname, '..')

const args = process.argv.slice(2)
const DRY_RUN     = args.includes('--dry-run')
const NO_DEPOSITS = args.includes('--no-deposits')

// ─── Config ──────────────────────────────────────────────────────────────────
const SOLANA_WALLET = process.env.SOLANA_AGENT_WALLET || '647TT6SWA48yrmH8Csb2QakeYMnCNh2oSFijLQpRksJw'
const MANTLE_WALLET = process.env.MANTLE_AGENT_WALLET || '0x21AF273dA03e695ead9d72B221Bd394f04D8A9A9'
const GAS_RESERVE_USD = parseFloat(process.env.GAS_RESERVE_USD || '5.00')

const CAPITAL_POOL_PATH = path.join(WORKSPACE, 'state', 'capital-pool.json')
const DEPOSITS_PATH     = path.join(WORKSPACE, 'state', 'deposits.json')

// ─── Helpers ─────────────────────────────────────────────────────────────────
function log(msg) { console.log(`[${new Date().toISOString().slice(11,19)}] [treasury] ${msg}`) }
function warn(msg) { console.warn(`[treasury] ⚠  ${msg}`) }

function loadJson(p, fallback) {
    if (!fs.existsSync(p)) return fallback
    try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fallback }
}

function saveJson(p, data) {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, JSON.stringify(data, null, 2))
}

function sendTelegram(msg) {
    const token = process.env.TELEGRAM_BOT_TOKEN
    const chatId = process.env.TELEGRAM_CHAT_ID
    if (!token || !chatId) return
    const body = JSON.stringify({ chat_id: chatId, text: msg, parse_mode: 'HTML' })
    const opts = {
        hostname: 'api.telegram.org', path: `/bot${token}/sendMessage`, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }
    const req = https.request(opts, () => {})
    req.on('error', () => {})
    req.write(body); req.end()
}

// ─── Balance fetch: Solana via byreal-cli ────────────────────────────────────
//
// Returns { totalUsd, tokens: [{ symbol, balance, usdValue }] } or null.
//
// byreal-cli wallet balance legitimately takes 11-20s (it queries Solana RPC for
// the wallet plus each open LP position). The old 20s ceiling was right at that
// edge, so under RPC load it threw ETIMEDOUT and the whole Solana book vanished
// from the dashboard. Raised to 120s on 2026-06-04 after an observed ETIMEDOUT on the
// 20:50 run at box load ~2-4 (the heavy wallet+5-positions query, not contention). One
// retry. A failure here must never be treated as "balance is zero": see carry-forward in main().
const SOLANA_FETCH_TIMEOUT_MS = parseInt(process.env.BYREAL_BALANCE_TIMEOUT_MS || '120000', 10)
const SOLANA_FETCH_ATTEMPTS   = 2

function fetchSolanaBalances() {
    const parseUsd = (v) => {
        if (typeof v === 'number') return v
        if (typeof v === 'string') {
            const m = v.match(/\$?([\d,]+\.?\d*)/)
            return m ? parseFloat(m[1].replace(/,/g, '')) : 0
        }
        return 0
    }

    for (let attempt = 1; attempt <= SOLANA_FETCH_ATTEMPTS; attempt++) {
        try {
            const raw = execSync('byreal-cli wallet balance -o json 2>/dev/null', {
                timeout: SOLANA_FETCH_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024,
            })
            const data = JSON.parse(raw)
            // Actual byreal-cli v0.3.6 shape:
            //   data: {
            //     address,
            //     balance: { sol: { amount_sol, amount_usd }, tokens: [{ symbol, amount_ui, amount_usd }] },
            //     totalUsd: "$19.63"
            //   }
            const bal = data.data?.balance
            if (!bal) { warn(`Solana balance fetch attempt ${attempt}: response had no balance object`); continue }

            const tokens = []
            if (bal.sol) {
                tokens.push({ symbol: 'SOL', balance: bal.sol.amount_sol || 0, usdValue: bal.sol.amount_usd || 0, isNative: true })
            }
            for (const t of (bal.tokens || [])) {
                tokens.push({
                    symbol: (t.symbol || '?').toUpperCase(),
                    balance: parseFloat(t.amount_ui || 0),
                    usdValue: parseUsd(t.amount_usd),
                    mint: t.mint,
                    isNative: false,
                })
            }
            const totalUsd = parseUsd(data.data?.totalUsd) || tokens.reduce((s, t) => s + (t.usdValue || 0), 0)
            return { totalUsd, tokens }
        } catch (e) {
            warn(`Solana balance fetch attempt ${attempt}/${SOLANA_FETCH_ATTEMPTS} failed: ${e.message}`)
        }
    }
    return null
}

// ─── Balance fetch: Mantle EOA via RPC ──────────────────────────────────────
//
// On Mantle: native gas token = MNT (~$0.50), staking asset = mETH (~ETH × 1.04).
// Sasha's EOA holds MNT for gas + (eventually) mETH as her treasury asset.
// Returns { mntBalance, methBalance, totalUsd } or null.
//
async function fetchMantleBalances(prices = {}) {
    const rpcUrl = process.env.MANTLE_RPC_URL || 'https://rpc.mantle.xyz'
    try {
        const nativeWei = await rpcCall(rpcUrl, 'eth_getBalance', [MANTLE_WALLET, 'latest'])
        const mntBalance = parseInt(nativeWei, 16) / 1e18
        const methAddr = '0xcDA86A272531e8640cD7F1a92c01839911B90bb0'
        const callData = '0x70a08231' + MANTLE_WALLET.slice(2).padStart(64, '0')
        const methBalanceWei = await rpcCall(rpcUrl, 'eth_call', [{ to: methAddr, data: callData }, 'latest'])
        const methBalance = parseInt(methBalanceWei, 16) / 1e18

        // Live prices (2026-11-30): the old fixed MNT $0.50 / ETH $4500 overstated the book.
        // mETH is priced directly; ETH x rate only when CoinGecko has no mETH price.
        const mntPrice = prices.MNT ?? null
        const methPrice = prices.METH ?? (prices.ETH != null ? prices.ETH * parseFloat(process.env.METH_TO_ETH_RATE || '1.04') : null)
        const unpriced = []
        if (mntPrice == null && mntBalance > 0) unpriced.push('MNT')
        if (methPrice == null && methBalance > 0) unpriced.push('METH')
        const totalUsd = (mntBalance * (mntPrice ?? 0)) + (methBalance * (methPrice ?? 0))
        return { mntBalance, methBalance, totalUsd, mntPriceUsd: mntPrice, methPriceUsd: methPrice, unpriced }
    } catch (e) {
        warn(`Mantle balance fetch failed: ${e.message}`)
        return null
    }
}

function rpcCall(url, method, params) {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
        const u = new URL(url)
        const req = https.request({
            hostname: u.hostname, path: u.pathname + u.search, method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        }, res => {
            let d = ''
            res.on('data', c => d += c)
            res.on('end', () => {
                try { const j = JSON.parse(d); j.error ? reject(new Error(j.error.message)) : resolve(j.result) }
                catch (e) { reject(e) }
            })
        })
        req.on('error', reject)
        req.setTimeout(15_000, () => { req.destroy(); reject(new Error('RPC timeout')) })
        req.write(body); req.end()
    })
}

// ─── Live prices (CoinGecko) ────────────────────────────────────────────────
//
// One call for every non-stable asset the wallets hold. On failure the last
// snapshot's prices are reused and flagged stale; an asset with no live or
// previous price is left unvalued (never a hard-coded guess).
const PRICE_IDS = {
    ETH: 'ethereum', WETH: 'ethereum', MNT: 'mantle', METH: 'mantle-staked-ether',
    OKB: 'okb', WOKB: 'okb', AERO: 'aerodrome-finance', CBBTC: 'coinbase-wrapped-btc', SOL: 'solana',
}
const STABLES_AT_PAR = new Set(['USDC', 'USDC.E', 'USDT', 'USDS', 'DAI', 'USD1'])

function httpsJson(url, { method = 'GET', body = null, timeoutMs = 15_000 } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(url)
        const payload = body ? JSON.stringify(body) : null
        const req = https.request({
            hostname: u.hostname, path: u.pathname + u.search, method,
            headers: { 'Accept': 'application/json', 'User-Agent': 'sasha-treasury/1',
                ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) },
        }, res => {
            let d = ''
            res.on('data', c => d += c)
            res.on('end', () => {
                if (res.statusCode >= 400) return reject(new Error(`HTTP ${res.statusCode} from ${u.hostname}`))
                try { resolve(JSON.parse(d)) } catch (e) { reject(e) }
            })
        })
        req.on('error', reject)
        req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error(`timeout ${u.hostname}`)) })
        if (payload) req.write(payload)
        req.end()
    })
}

async function fetchPrices(previous) {
    const ids = [...new Set(Object.values(PRICE_IDS))].join(',')
    try {
        const j = await httpsJson(`https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`)
        const prices = {}
        for (const [sym, id] of Object.entries(PRICE_IDS)) {
            if (j[id]?.usd != null) prices[sym] = j[id].usd
        }
        if (!Object.keys(prices).length) throw new Error('empty price response')
        return { prices, stale: false, at: new Date().toISOString() }
    } catch (e) {
        warn(`Price fetch failed: ${e.message}`)
        if (previous?.pricesUsd) return { prices: previous.pricesUsd, stale: true, at: previous.pricesAt || null }
        return { prices: {}, stale: true, at: null }
    }
}

function priceOf(sym, prices) {
    const s = sym.toUpperCase()
    if (STABLES_AT_PAR.has(s)) return 1
    return prices[s] ?? null
}

// ─── EVM wallets (every wallet Sasha's runtime holds a key for) ─────────────
//
// main   0x21AF…A9A9: Base LP wallet + Mantle ERC-8004 EOA (same key)
// hedge  0xFAef…Ed04: Hyperliquid hedge account; gas on Arbitrum
// keeper 0xe451…1d1f: X Layer oracle keeper
const HEDGE_WALLET  = process.env.HL_WALLET_ADDRESS || '0xFAef67C0ee18dD89eaAA91a3d485e48949F7Ed04'
const XLAYER_WALLET = process.env.XLAYER_AGENT_WALLET || '0xe451278F3ce3f80d2F18ab292Ad2C3dAfE461d1f'
const BASE_WALLET   = process.env.LP_BASE_WALLET || MANTLE_WALLET

const EVM_WALLETS = [
    { id: 'base-main', chain: 'base', role: 'LP wallet', wallet: BASE_WALLET, native: 'ETH',
      rpc: process.env.BASE_RPC_URL || 'https://mainnet.base.org',
      tokens: { USDC: ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 6], WETH: ['0x4200000000000000000000000000000000000006', 18],
                AERO: ['0x940181a94A35A4569E4529A3CDfB74e38FD98631', 18], CBBTC: ['0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', 8] } },
    // sasha.base.eth: creator.bid agent wallet (token() = $SASHA). Holds ETH and most of the
    // $SASHA supply; $SASHA has no market price, so it is listed and left unvalued.
    { id: 'base-agent-wallet', chain: 'base', role: 'creator.bid agent wallet', wallet: process.env.BASE_AGENT_SAFE || '0x783363427f4dd64e97b5ec0cb5c94b2b8cac13b9', native: 'ETH',
      rpc: process.env.BASE_RPC_URL || 'https://mainnet.base.org',
      tokens: { USDC: ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 6], WETH: ['0x4200000000000000000000000000000000000006', 18],
                BID: ['0xa1832f7f4e534ae557f9b5ab76de54b1873e498b', 18], SASHA: ['0x6fd3dbdd16a9db5d11f859034584270272e557f5', 18] } },
    // AGENT_PRIVATE_KEY EOA, controller of sasha.base.eth
    { id: 'base-controller', chain: 'base', role: 'controller EOA', wallet: process.env.BASE_CONTROLLER_WALLET || '0xba3BB320d35773ae0C44843BC5D7e5B3B0B08601', native: 'ETH',
      rpc: process.env.BASE_RPC_URL || 'https://mainnet.base.org',
      tokens: { USDC: ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 6], WETH: ['0x4200000000000000000000000000000000000006', 18] } },
    { id: 'arbitrum-hedge', chain: 'arbitrum', role: 'hedge gas', wallet: HEDGE_WALLET, native: 'ETH',
      rpc: process.env.ARBITRUM_RPC_URL || 'https://arb1.arbitrum.io/rpc',
      tokens: { USDC: ['0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 6] } },
    { id: 'xlayer-keeper', chain: 'xlayer', role: 'oracle keeper', wallet: XLAYER_WALLET, native: 'OKB',
      rpc: process.env.XLAYER_RPC_URL || 'https://rpc.xlayer.tech',
      tokens: { 'USDC.E': ['0x74b7F16337b8972027F6196A17a631aC6dE26d22', 6], WOKB: ['0xe538905cf8410324e03A5A23C1c177a474D59b2b', 18] } },
]

async function fetchEvmWallet(w, prices) {
    const tokens = []
    const nativeWei = await rpcCall(w.rpc, 'eth_getBalance', [w.wallet, 'latest'])
    const nat = parseInt(nativeWei, 16) / 1e18
    tokens.push({ symbol: w.native, balance: nat, isNative: true })
    const owner = w.wallet.slice(2).toLowerCase().padStart(64, '0')
    for (const [sym, [addr, dec]] of Object.entries(w.tokens)) {
        const raw = await rpcCall(w.rpc, 'eth_call', [{ to: addr, data: '0x70a08231' + owner }, 'latest'])
        const bal = Number(BigInt(raw || '0x0')) / 10 ** dec
        if (bal > 0) tokens.push({ symbol: sym, balance: bal, contract: addr, isNative: false })
    }
    return valueTokens(tokens, prices)
}

function valueTokens(tokens, prices) {
    let totalUsd = 0
    const unpriced = []
    for (const t of tokens) {
        const p = priceOf(t.symbol, prices)
        t.balance = Math.round(t.balance * 1e8) / 1e8
        t.usdValue = p == null ? null : Math.round(t.balance * p * 100) / 100
        if (p == null) { if (t.balance > 0) unpriced.push(t.symbol) } else totalUsd += t.balance * p
    }
    return { totalUsd: Math.round(totalUsd * 100) / 100, tokens, unpriced }
}

async function fetchHyperliquid(wallet) {
    const url = 'https://api.hyperliquid.xyz/info'
    const perp = await httpsJson(url, { method: 'POST', body: { type: 'clearinghouseState', user: wallet } })
    const spot = await httpsJson(url, { method: 'POST', body: { type: 'spotClearinghouseState', user: wallet } })
    const perpAccountUsd = parseFloat(perp?.marginSummary?.accountValue || '0')
    const spotBalances = (spot?.balances || []).filter(b => parseFloat(b.total) > 0)
        .map(b => ({ symbol: b.coin.toUpperCase(), balance: parseFloat(b.total) }))
    const spotValued = valueTokens(spotBalances, {})   // HL spot: stables at par, others unvalued
    return {
        totalUsd: Math.round((perpAccountUsd + spotValued.totalUsd) * 100) / 100,
        perpAccountUsd: Math.round(perpAccountUsd * 100) / 100,
        openPositions: (perp?.assetPositions || []).length,
        tokens: spotValued.tokens, unpriced: spotValued.unpriced,
    }
}

// Each wallet is read on its own; a failed read carries the last good value
// forward flagged stale (same rule as the Solana book), never zero.
async function fetchAllWallets(previous, prices, now) {
    const prevById = Object.fromEntries((previous?.wallets || []).map(w => [w.id, w]))
    const jobs = [
        ...EVM_WALLETS.map(w => ({ meta: { id: w.id, chain: w.chain, role: w.role, wallet: w.wallet }, run: () => fetchEvmWallet(w, prices) })),
        { meta: { id: 'hyperliquid-hedge', chain: 'hyperliquid', role: 'hedge margin', wallet: HEDGE_WALLET }, run: () => fetchHyperliquid(HEDGE_WALLET) },
    ]
    const out = []
    for (const j of jobs) {
        try {
            const r = await j.run()
            out.push({ ...j.meta, ...r, stale: false, lastGoodAt: now })
        } catch (e) {
            warn(`${j.meta.id} balance fetch failed: ${e.message}`)
            const prev = prevById[j.meta.id]
            if (prev) out.push({ ...prev, stale: true, staleSince: prev.staleSince || now })
            else out.push({ ...j.meta, totalUsd: null, tokens: [], stale: true, error: e.message.slice(0, 120) })
        }
    }
    return out
}

// ─── Deposit detection (Solana, from the chain) ─────────────────────────────
//
// A deposit is money someone else sent: a successful transaction that raised
// her balance and that her wallet did NOT sign. Her own LP closes, claims and
// swaps are signed by her, so they never count (2026-12-01: the old rule
// compared balances between snapshots and logged every LP close as a deposit).
//
// Cursor: the newest signature already examined, kept in deposits.json. The
// first run only sets the cursor (no backfill). If the RPC fails, nothing is
// reported and the cursor stays put, so the next run looks at the same window.
const SOLANA_RPC = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com'
const SOLANA_STABLE_MINTS = {
    EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'USDC',
    Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 'USDT',
    USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB: 'USD1',
}
const DEPOSIT_MIN_USD = 1   // ignore dust
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function detectDeposits(cursor, prices) {
    const sigs = await rpcCall(SOLANA_RPC, 'getSignaturesForAddress',
        [SOLANA_WALLET, cursor ? { until: cursor, limit: 100 } : { limit: 1 }])
    if (!sigs.length) return { deposits: [], cursor }
    const newest = sigs[0].signature
    if (!cursor) return { deposits: [], cursor: newest, initialized: true }
    if (sigs.length === 100) warn('100+ Solana txs since last run: only the newest 100 checked for deposits')

    const deposits = []
    for (const s of [...sigs].reverse()) {
        if (s.err) continue
        // The public RPC rate-limits getTransaction: pace the calls, retry once on a limit.
        await sleep(500)
        const params = [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]
        const tx = await rpcCall(SOLANA_RPC, 'getTransaction', params)
            .catch(async e => { if (!/too many|429/i.test(e.message)) throw e; await sleep(5000); return rpcCall(SOLANA_RPC, 'getTransaction', params) })
        if (!tx || tx.meta?.err) continue
        const keys = tx.transaction.message.accountKeys
        const self = keys.find(k => k.pubkey === SOLANA_WALLET)
        if (!self || self.signer) continue          // her own action, or not touching her account
        const at = tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : new Date().toISOString()

        const tokenDelta = {}
        for (const [list, sign] of [[tx.meta.preTokenBalances || [], -1], [tx.meta.postTokenBalances || [], 1]]) {
            for (const b of list) {
                if (b.owner !== SOLANA_WALLET) continue
                tokenDelta[b.mint] = (tokenDelta[b.mint] || 0) + sign * Number(b.uiTokenAmount.uiAmount || 0)
            }
        }
        for (const [mint, amount] of Object.entries(tokenDelta)) {
            const symbol = SOLANA_STABLE_MINTS[mint]
            if (symbol && amount >= DEPOSIT_MIN_USD) deposits.push({ symbol, amount, usdValue: amount, signature: s.signature, detectedAt: at })
        }
        const i = keys.indexOf(self)
        const sol = ((tx.meta.postBalances[i] || 0) - (tx.meta.preBalances[i] || 0)) / 1e9
        const solUsd = prices.SOL != null ? sol * prices.SOL : null
        if (sol > 0 && solUsd != null && solUsd >= DEPOSIT_MIN_USD) deposits.push({ symbol: 'SOL', amount: sol, usdValue: solUsd, signature: s.signature, detectedAt: at })
    }
    return { deposits, cursor: newest }
}

// ─── Main ────────────────────────────────────────────────────────────────────
async function main() {
    log(`Starting treasury snapshot — mode: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}`)

    const now = new Date().toISOString()
    const previous = loadJson(CAPITAL_POOL_PATH, null)   // loaded up front for carry-forward + deposit detection

    const priceRead = await fetchPrices(previous)
    const solanaLive = fetchSolanaBalances()
    const mantle = await fetchMantleBalances(priceRead.prices)
    const wallets = await fetchAllWallets(previous, priceRead.prices, now)

    // Carry-forward guard: a transient byreal-cli timeout must NEVER blank the
    // Solana book (that is the bug that made the dashboard read $1.46 instead of
    // ~$19). On a failed live read, reuse the last good Solana snapshot and flag
    // it stale rather than writing null. The dashboard surfaces `stale` instead
    // of silently dropping the position.
    let solanaForSnapshot = null
    let solanaStale = false
    if (solanaLive) {
        solanaForSnapshot = {
            wallet: SOLANA_WALLET,
            totalUsd: Math.round(solanaLive.totalUsd * 100) / 100,
            tokens: solanaLive.tokens,
            stale: false,
            lastGoodAt: now,
        }
    } else if (previous?.solana && previous.solana.totalUsd != null) {
        solanaForSnapshot = {
            ...previous.solana,
            stale: true,
            staleSince: previous.solana.staleSince || now,
            lastGoodAt: previous.solana.lastGoodAt || previous.updatedAt || null,
        }
        solanaStale = true
        warn(`Solana balance unavailable — carrying forward last good snapshot ($${previous.solana.totalUsd}) flagged STALE (last good: ${solanaForSnapshot.lastGoodAt})`)
    }

    if (!solanaForSnapshot && !mantle) {
        warn('Both balance fetches failed and no prior Solana snapshot to carry forward — aborting')
        process.exit(1)
    }

    // poolUsd keeps its old scope (Solana + Mantle): position-sizer.js and byreal-trade.js
    // size Solana trades from it, and money on Base or Hyperliquid cannot fund those.
    // totalUsd is every wallet Sasha holds a key for (the dashboard's idle book).
    const deployableUsd = (solanaForSnapshot?.totalUsd || 0) + (mantle?.totalUsd || 0)
    const poolUsd = Math.max(0, deployableUsd - GAS_RESERVE_USD)
    const walletsUsd = wallets.reduce((s, w) => s + (w.totalUsd || 0), 0)
    const totalUsd = deployableUsd + walletsUsd
    const unpriced = [...new Set([...(mantle?.unpriced || []), ...wallets.flatMap(w => w.unpriced || [])])]

    const snapshot = {
        version: 1,
        updatedAt: now,
        gasReserveUsd: GAS_RESERVE_USD,
        totalUsd: Math.round(totalUsd * 100) / 100,
        poolUsd: Math.round(poolUsd * 100) / 100,
        poolScope: 'solana+mantle',
        walletsStale: wallets.filter(w => w.stale).map(w => w.id),
        unpriced,
        pricesUsd: priceRead.prices,
        pricesAt: priceRead.at,
        pricesStale: priceRead.stale,
        solanaStale,
        solana: solanaForSnapshot ? {
            ...solanaForSnapshot,
            totalUsd: Math.round(solanaForSnapshot.totalUsd * 100) / 100,
        } : null,
        mantle: mantle ? {
            wallet: MANTLE_WALLET,
            mntBalance: Math.round(mantle.mntBalance * 1e6) / 1e6,
            methBalance: Math.round(mantle.methBalance * 1e6) / 1e6,
            totalUsd: Math.round(mantle.totalUsd * 100) / 100,
            mntPriceUsd: mantle.mntPriceUsd,
            methPriceUsd: mantle.methPriceUsd,
        } : null,
        wallets,
    }

    log(`Total USD: $${snapshot.totalUsd} | Pool (post gas reserve): $${snapshot.poolUsd}`)
    if (snapshot.solana) log(`  Solana: $${snapshot.solana.totalUsd} (${(snapshot.solana.tokens||[]).length} tokens)${solanaStale ? ' [STALE — carried forward]' : ''}`)
    if (mantle) log(`  Mantle: $${snapshot.mantle.totalUsd} (MNT ${snapshot.mantle.mntBalance}, mETH ${snapshot.mantle.methBalance})`)
    for (const w of wallets) log(`  ${w.id}: $${w.totalUsd ?? '?'}${w.stale ? ' [STALE]' : ''}`)
    if (unpriced.length) warn(`unpriced (not counted): ${unpriced.join(', ')}`)

    // ── Deposit detection (from the chain, see detectDeposits) ─────────────
    let newDeposits = []
    let depositCursor = null
    const depositLog = loadJson(DEPOSITS_PATH, { version: 1, entries: [] })
    if (!NO_DEPOSITS) {
        try {
            // DEPOSIT_TEST_CURSOR replays an older window; honoured only in --dry-run (nothing written)
            const startCursor = (DRY_RUN && process.env.DEPOSIT_TEST_CURSOR) || depositLog.solanaCursor || null
            const r = await detectDeposits(startCursor, priceRead.prices)
            const known = new Set((depositLog.entries || []).map(e => e.signature).filter(Boolean))
            newDeposits = r.deposits.filter(d => !known.has(d.signature))
            depositCursor = r.cursor
            if (r.initialized) log(`Deposit cursor initialized at ${r.cursor.slice(0, 8)}… (no backfill)`)
            if (newDeposits.length) {
                log(`💰 Detected ${newDeposits.length} deposit(s):`)
                for (const d of newDeposits) log(`  +${d.amount.toFixed(4)} ${d.symbol} ($${d.usdValue.toFixed(2)}) tx ${d.signature.slice(0, 8)}…`)
            }
        } catch (e) {
            warn(`Deposit check skipped (cursor kept): ${e.message}`)
        }
    }

    if (DRY_RUN) {
        console.log('\n[treasury][dry-run] snapshot:')
        console.log(JSON.stringify(snapshot, null, 2))
        return
    }

    saveJson(CAPITAL_POOL_PATH, snapshot)
    log(`Saved capital pool to ${CAPITAL_POOL_PATH}`)

    if (depositCursor && depositCursor !== depositLog.solanaCursor) {
        depositLog.solanaCursor = depositCursor
        depositLog.rule = 'incoming transfer her wallet did not sign (chain check, 2026-12-01)'
        for (const d of newDeposits) depositLog.entries.push({ ...d, poolUsdAfter: snapshot.poolUsd })
        depositLog.updatedAt = new Date().toISOString()
        saveJson(DEPOSITS_PATH, depositLog)
    }

    if (newDeposits.length) {

        // Telegram + queue a tweet (tweet integration via Buffer is in post_to_buffer.js;
        // for now we just alert Gabriel via Telegram. The tweet step is wired in Pillar 5.)
        const summary = newDeposits.map(d => `+${d.amount.toFixed(2)} ${d.symbol}`).join(', ')
        sendTelegram(
            `💰 <b>[DEPOSIT]</b> ${summary}\n` +
            `Capital pool now: $${snapshot.poolUsd}\n` +
            `Next signal cycle will use new pool size.`
        )
    }
}

main().catch(err => {
    console.error('[treasury] Fatal:', err.message)
    sendTelegram(`💥 [TREASURY] Fatal: ${err.message}`)
    process.exit(1)
})
