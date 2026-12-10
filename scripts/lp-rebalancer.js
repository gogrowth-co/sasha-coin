#!/usr/bin/env node
/**
 * lp-rebalancer.js — LP position rebalance executor
 *
 * Called when position-monitor.js writes content/lp-rebalance-signal.json.
 *
 * Action types:
 *   OOR_ALERT     — notify-only: sustained OOR (>=12h). NO on-chain action. Hold & evaluate.
 *   CLOSE_REOPEN  — manual recenter only (no longer emitted by the OOR auto-path): close, claim, reopen
 *   CLAIM_FEES    — fees above threshold: claim without closing
 *   DELEVERAGE    — HF falling: repay portion of Morpho loan
 *
 * Kill-switch (killSwitch:true): executes CLOSE_POSITION only, no reopen. Fires Telegram alert.
 * As of 2026-07-05 (H-3, security-audit-fable5-2026-07-04.md) EVERY killSwitch action also
 * carries confirmGated:true — stop-loss, HF emergency, and funding-kill used to auto-execute
 * from the 30-min cron with no human gate and no historical validation of the thresholds.
 * 2026-12-01 (Gabriel: "needs to be automated"): KILLs auto-execute again. Base closes now go
 * through lp-close.js (before this, a Base KILL moved nothing on-chain but reported EXECUTED);
 * a failed close alerts [KILL FAILED], keeps the position open and retries next cycle; a closed
 * Base LP triggers hedge-executor at once to close its short. LP_KILL_REQUIRE_CONFIRM=1 restores the gate.
 *
 * Usage:
 *   node scripts/lp-rebalancer.js                    # dry-run (default)
 *   node scripts/lp-rebalancer.js --execute          # live execution
 *   node scripts/lp-rebalancer.js --position <id>    # one position only
 *   node scripts/lp-rebalancer.js --chain solana
 *
 * Sasha Coin — Liquidity Miner v1
 */

import { execSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import https from 'https'
import { fileURLToPath } from 'url'
import { shouldAlert, recordAlert, clearAlert, normalizeReason } from './lib/alert-throttle.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WORKSPACE = process.env.OPENCLAW_WORKSPACE || path.resolve(__dirname, '..')

const args = process.argv.slice(2)
const EXECUTE      = args.includes('--execute')
// KILLs auto-execute (Gabriel 2026-12-01: "needs to be automated"). The 2026-07-05 gate cost the
// 2026-08-19 position ~5 h: the hedge was liquidated at 15:27 and the LP was closed by hand at 20:22.
// LP_KILL_REQUIRE_CONFIRM=1 puts the gate back (then --confirm-kill / LP_KILL_OK=1 releases it).
const KILL_GATE    = process.env.LP_KILL_REQUIRE_CONFIRM === '1'
const CONFIRM_KILL = !KILL_GATE || args.includes('--confirm-kill') || process.env.LP_KILL_OK === '1'
const POSITION_ARG = (() => { const i = args.indexOf('--position'); return i !== -1 ? args[i+1] : null })()
const CHAIN_ARG    = (() => { const i = args.indexOf('--chain');    return i !== -1 ? args[i+1] : null })()

const SIGNAL_PATH    = path.join(WORKSPACE, 'content', 'lp-rebalance-signal.json')
const POSITIONS_PATH = path.join(WORKSPACE, 'state',   'lp-positions.json')
const REBALANCE_LOG  = path.join(WORKSPACE, 'state',   'lp-rebalance-log.json')

const CONFIG = {
    defaultRangeHalfWidthPct: 0.12,  // +/-12% around current price on reopen
    minClaimUsd: 5,
    targetHf: 1.50,
    attest: true,
    maxSignalAgeMinutes: 30,
}

function log(msg) { console.log(`[${new Date().toISOString().slice(11,19)}] [rebalancer] ${msg}`) }
function warn(msg) { console.warn(`[rebalancer] ⚠  ${msg}`) }

function sendTelegram(msg) {
    const token  = process.env.TELEGRAM_BOT_TOKEN
    const chatId = process.env.TELEGRAM_CHAT_ID
    if (!token || !chatId) return Promise.resolve(false)
    const body = JSON.stringify({ chat_id: chatId, text: msg, parse_mode: 'HTML' })
    const options = {
        hostname: 'api.telegram.org', path: `/bot${token}/sendMessage`, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }
    // Resolves true only when Telegram accepted the message (cooldowns are recorded on delivery only).
    return new Promise((resolve) => {
        const req = https.request(options, (res) => { res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300) })
        req.setTimeout(15000, () => { req.destroy(); resolve(false) })
        req.on('error', () => resolve(false)); req.write(body); req.end()
    })
}

function loadJson(p) {
    try { if (!fs.existsSync(p)) return null; return JSON.parse(fs.readFileSync(p, 'utf8')) }
    catch(e) { return null }
}

function saveJson(p, data) {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, JSON.stringify(data, null, 2))
}

function appendLog(entry) {
    const store = loadJson(REBALANCE_LOG) || {}
    store.entries = Array.isArray(store.entries) ? store.entries : []
    store.entries.unshift({ ...entry, loggedAt: new Date().toISOString() })
    store.entries = store.entries.slice(0, 200)
    saveJson(REBALANCE_LOG, store)
}

function byrealExec(cmd, dryRun) {
    const fullCmd = dryRun ? `${cmd} --dry-run` : `${cmd} --confirm`
    log(`byreal: ${fullCmd}`)
    try {
        const out = execSync(fullCmd, { timeout: 60_000, encoding: 'utf8' })
        return { success: true, output: out.trim() }
    } catch (e) {
        return { success: false, error: e.message, output: e.stdout || '' }
    }
}

function byrealGetPosition(id) {
    try {
        return JSON.parse(execSync(`byreal-cli position status --id ${id} -o json`, { timeout: 20_000, encoding: 'utf8' }))
    } catch(e) { warn(`byreal status failed: ${e.message}`); return null }
}

function writeAttestation(action, pool, txSig) {
    if (!CONFIG.attest) return
    try {
        const cmd = `node scripts/erc8004-write.js --action ${action}${pool ? ` --pool ${pool}` : ''}${txSig ? ` --tx ${txSig}` : ''}${EXECUTE ? '' : ' --dry-run'}`
        execSync(cmd, { timeout: 30_000, encoding: 'utf8' })
        log(`ERC-8004 attestation: ${action}`)
    } catch(e) { warn(`ERC-8004 failed (non-fatal): ${e.message}`) }
}

// --- Action handlers ---

async function claimFees(position, dryRun) {
    log(`CLAIM_FEES — ${position.id} (${position.symbol}) pending $${position.pendingFeesUsd?.toFixed(2)}`)
    if (position.chain === 'solana') {
        const result = byrealExec(`byreal-cli position claim --id ${position.id}`, dryRun)
        if (!result.success && !dryRun) return { success: false, error: result.error }
        const txMatch = result.output.match(/signature[:\s]+([A-Za-z0-9]{80,})/i)
        const txSig = txMatch ? txMatch[1] : null
        if (txSig) writeAttestation('CLAIM_FEES', position.symbol, txSig)
        return { success: true, action: 'CLAIM_FEES', txSig }
    }
    // Base path — delegate to lp-harvest.js (handles unstake → collect → restake)
    log(`[claim] Base position — invoking lp-harvest.js`)
    try {
        const harvestScript = path.join(WORKSPACE, 'scripts', 'lp-harvest.js')
        const cmd = `node ${harvestScript} --position ${position.id}${dryRun ? '' : ' --execute'}`
        const out = execSync(cmd, { timeout: 300_000, encoding: 'utf8', stdio: 'pipe' })
        // Parse total realized from last "Realized:" line
        const m = out.match(/Realized:.* = \$([\d.]+)/)
        const totalUsd = m ? parseFloat(m[1]) : 0
        writeAttestation('CLAIM_FEES', position.symbol, null)
        return { success: true, action: 'CLAIM_FEES', chain: 'base', totalUsd, dry: dryRun }
    } catch (e) {
        warn(`lp-harvest.js failed: ${e.message}`)
        return { success: false, action: 'CLAIM_FEES', chain: 'base', error: e.message }
    }
}

async function closeAndReopen(position, dryRun) {
    log(`CLOSE_REOPEN — ${position.id} (${position.symbol})`)
    if (position.chain === 'solana') {
        const status = byrealGetPosition(position.id)
        const currentPrice = status?.currentPrice || position.currentPrice
        if (!currentPrice) return { success: false, error: 'No current price' }

        const hw = CONFIG.defaultRangeHalfWidthPct
        const newLower = currentPrice * (1 - hw)
        const newUpper = currentPrice * (1 + hw)
        log(`  New range: ${newLower.toFixed(4)} – ${newUpper.toFixed(4)}`)

        const closeResult = byrealExec(`byreal-cli position close --id ${position.id}`, dryRun)
        if (!closeResult.success && !dryRun) return { success: false, error: closeResult.error }

        const openResult = byrealExec(
            `byreal-cli position open --pool ${position.poolAddress} --amount ${position.capitalUsd} ` +
            `--range-lower ${newLower.toFixed(4)} --range-upper ${newUpper.toFixed(4)}`, dryRun
        )
        if (!openResult.success && !dryRun) return { success: false, error: openResult.error, phase: 'reopen' }

        const newIdMatch = openResult.output.match(/position[_\s]+id[:\s]+([A-Za-z0-9_-]+)/i)
        const newPositionId = newIdMatch ? newIdMatch[1] : null
        log(`  Reopened -> new position ${newPositionId || '(dry-run)'}`)
        writeAttestation('CLOSE_REOPEN', position.symbol, null)
        return { success: true, action: 'CLOSE_REOPEN', oldPositionId: position.id, newPositionId, newLower, newUpper, currentPrice }
    }
    log(`[reopen] Base position — ethers.js NftPosManager (see base-defi-stack skill)`)
    if (!dryRun) warn('Base close/reopen requires AGENT_PRIVATE_KEY')
    return { success: dryRun, action: 'CLOSE_REOPEN', chain: 'base', dry: dryRun }
}

// Base close through lp-close.js. Its exit code is the contract: 0 = fully exited,
// 3 = liquidity already 0 with tokens still owed (sweep with --collect-only), anything else = failed.
function baseClose(position, dryRun) {
    if (!position.nftTokenId || !position.poolAddress) return { success: false, error: 'position has no nftTokenId/poolAddress' }
    if (position.staked) return { success: false, error: 'NFT is staked in a gauge: unstake before closing (not automated)' }
    const venue = (position.project || '').includes('aerodrome') ? 'aerodrome' : 'uniswap'
    const base = `node ${path.join(WORKSPACE, 'scripts', 'lp-close.js')} --token-id ${position.nftTokenId} --pool ${position.poolAddress} --venue ${venue}`
    const run = (extra) => {
        const cmd = `${base}${extra}${dryRun ? '' : ' --execute'}`
        log(`lp-close: ${cmd}`)
        try { return { code: 0, out: execSync(cmd, { cwd: WORKSPACE, timeout: 240_000, encoding: 'utf8' }) } }
        catch (e) { return { code: e.status ?? 1, out: `${e.stdout || ''}${e.stderr || ''}` } }
    }
    let r = run('')
    if (r.code === 3) r = run(' --collect-only')
    const txs = [...r.out.matchAll(/tx (0x[0-9a-fA-F]{64})/g)].map(m => m[1])
    if (r.code !== 0) return { success: false, error: `lp-close exit ${r.code}: ${r.out.trim().split('\n').slice(-2).join(' | ')}`, txs }
    return { success: true, txs, output: r.out.trim().split('\n').slice(-3).join(' | ') }
}

async function killPosition(position, reason, dryRun) {
    log(`🚨 KILL SWITCH — ${position.id} reason: ${reason}`)
    let result
    if (position.chain === 'solana') result = byrealExec(`byreal-cli position close --id ${position.id}`, dryRun)
    else result = baseClose(position, dryRun)

    if (!result.success) {
        // Never report a close that did not happen: the position stays open and the signal is kept.
        warn(`KILL FAILED for ${position.id}: ${result.error}`)
        sendTelegram(
            `⛔ <b>[KILL FAILED]</b> ${position.symbol} (${position.chain}) is STILL OPEN\n` +
            `Reason to close: ${reason}\nError: ${String(result.error).slice(0, 300)}\n` +
            `The rebalancer retries on the next cycle.`
        )
        return { ...result, action: 'KILL', reason, positionId: position.id }
    }
    writeAttestation('CLOSE_LP_POSITION', position.symbol, (result.txs || [])[0] || null)
    sendTelegram(
        `🚨 <b>[KILL SWITCH]</b> Position ${position.id} CLOSED\n` +
        `Pair: ${position.symbol} | Chain: ${position.chain}\nReason: ${reason}\n` +
        `${dryRun ? '🔍 DRY RUN' : '✅ EXECUTED' + ((result.txs || []).length ? `\nTx: ${result.txs.join(', ')}` : '')}`
    )
    if (!dryRun) clearAlert(WORKSPACE, `lp-rebalancer:kill-pending:${position.id}`)
    return { ...result, action: 'KILL', reason, positionId: position.id }
}

// After a Base LP is closed its hedge is orphaned: run the hedge executor now (it sweeps shorts
// with no backing LP) instead of waiting up to 30 min for its own cron.
function closeOrphanedHedge() {
    const cmd = `node ${path.join(WORKSPACE, 'scripts', 'hedge-executor.js')} --execute`
    log(`hedge: ${cmd}`)
    try {
        const out = execSync(cmd, { cwd: WORKSPACE, timeout: 180_000, encoding: 'utf8', env: { ...process.env, HEDGE_LIVE_OK: '1' } })
        log(`hedge: ${out.trim().split('\n').slice(-3).join(' | ')}`)
    } catch (e) {
        warn(`hedge close after KILL failed (its own cron retries in <=30 min): ${e.message}`)
        sendTelegram(`⚠️ <b>[HEDGE]</b> LP closed but the hedge close failed: ${String(e.message).slice(0, 200)}. hedge-executor cron retries within 30 min.`)
    }
}

async function deleverage(position, currentHf, dryRun) {
    log(`DELEVERAGE — ${position.id} HF=${currentHf.toFixed(3)} target=${CONFIG.targetHf}`)
    const borrowed   = position.morpho?.borrowedUsd || 0
    const collateral = position.morpho?.collateralUsd || 0
    const lltv       = position.morpho?.lltv || 0.86
    const repayUsd   = Math.max(0, borrowed - (collateral * lltv) / CONFIG.targetHf)
    log(`  Repay: $${repayUsd.toFixed(2)} USDC to reach HF ${CONFIG.targetHf}`)
    if (dryRun) return { success: true, action: 'DELEVERAGE', repayUsd, dry: true }
    warn('Morpho repay requires AGENT_PRIVATE_KEY + ALCHEMY_BASE_RPC — Phase 3')
    return { success: false, action: 'DELEVERAGE', error: 'Not yet wired — Phase 3', repayUsd }
}

function updatePositionsState(actionResults) {
    const store = loadJson(POSITIONS_PATH)
    if (!store) return
    for (const result of actionResults) {
        if (!result.success) continue
        if (result.action === 'KILL' || result.action === 'CLOSE_REOPEN') {
            const idx = store.positions.findIndex(p => p.id === (result.oldPositionId || result.positionId))
            if (idx !== -1) {
                const closed = store.positions.splice(idx, 1)[0]
                store.closedPositions = store.closedPositions || []
                store.closedPositions.push({ ...closed, status: 'closed', closedAt: new Date().toISOString(), closeReason: result.action })
            }
            if (result.action === 'CLOSE_REOPEN' && result.newPositionId) {
                store.positions.push({ id: result.newPositionId, openedAt: new Date().toISOString(), lowerPrice: result.newLower, upperPrice: result.newUpper })
            }
        }
        if (result.action === 'CLAIM_FEES') {
            const pos = store.positions.find(p => p.id === result.positionId)
            if (pos) { pos.lastClaimAt = new Date().toISOString(); pos.pendingFeesUsd = 0 }
        }
    }
    store.lastRebalancedAt = new Date().toISOString()
    saveJson(POSITIONS_PATH, store)
    log('Updated state/lp-positions.json')
}

// --- Main ---

async function main() {
    log(`Starting rebalancer — mode: ${EXECUTE ? 'LIVE EXECUTION' : 'DRY RUN'}`)
    if (!EXECUTE) log('Pass --execute to run live trades')

    const signal = loadJson(SIGNAL_PATH)
    if (!signal) { log('No rebalance signal — nothing to do'); process.exit(0) }

    const signalAge = (Date.now() - new Date(signal.generatedAt).getTime()) / 60_000
    if (signalAge > CONFIG.maxSignalAgeMinutes) {
        warn(`Signal is ${signalAge.toFixed(0)}m old (max ${CONFIG.maxSignalAgeMinutes}m) — regenerate`)
        process.exit(1)
    }
    log(`Signal loaded: ${signal.rebalanceActions?.length || 0} actions, ${signalAge.toFixed(0)}m ago`)

    let actions = signal.rebalanceActions || []
    if (POSITION_ARG) actions = actions.filter(a => a.positionId === POSITION_ARG)
    if (CHAIN_ARG)    actions = actions.filter(a => a.chain === CHAIN_ARG)
    if (!actions.length) { log('No matching actions — done'); process.exit(0) }

    const results = []
    let pendingConfirmation = false   // true if a confirm-gated KILL was held back (keep the signal, don't mutate state)
    const store = loadJson(POSITIONS_PATH)

    for (const action of actions) {
        const position = store?.positions?.find(p => p.id === action.positionId)
        if (!position) { warn(`Position ${action.positionId} not found — skipping`); continue }
        const monitorData = signal.positions?.find(p => p.id === action.positionId)
        if (monitorData) Object.assign(position, monitorData)

        // Confirm-gated KILL: never auto-execute from cron. Alert + hold for a manual --confirm-kill run.
        if (action.killSwitch && action.confirmGated && !CONFIRM_KILL) {
            pendingConfirmation = true
            log(`⛔ KILL for ${action.positionId} is confirm-gated — NOT auto-executing (run with --confirm-kill to execute). Reason: ${action.reason}`)

            // Throttled: this was previously re-sent verbatim every 30-min cron cycle for as
            // long as the KILL sat unconfirmed — the dominant source of Telegram noise found
            // in the 2026-08-19 notification audit. Now it alerts immediately on first flag
            // and on any real change in cause (normalizeReason strips the drifting minute/%
            // numbers), then throttles identical repeats to once per cooldown window.
            const alertKey = `lp-rebalancer:kill-pending:${action.positionId}`
            const fingerprint = normalizeReason(action.reason)
            if (shouldAlert(WORKSPACE, alertKey, fingerprint)) {
                const delivered = await sendTelegram(
                    `🚨 <b>[KILL PENDING CONFIRMATION]</b> ${position.symbol} (${position.chain})\n` +
                    `Reason: ${action.reason}\n` +
                    `The monitor flagged a KILL. It will NOT auto-execute.\n` +
                    `To execute: <code>node scripts/lp-rebalancer.js --execute --confirm-kill --position ${action.positionId}</code>`
                )
                if (delivered) recordAlert(WORKSPACE, alertKey, fingerprint)
                else log(`  KILL PENDING alert not delivered — cooldown NOT recorded, will retry next run`)
            } else {
                log(`  (KILL PENDING CONFIRMATION Telegram suppressed — unchanged, within cooldown)`)
            }
            const gatedResult = { positionId: action.positionId, success: false, action: 'KILL_PENDING_CONFIRMATION', skipped: true, reason: action.reason }
            results.push(gatedResult)
            appendLog({ symbol: position.symbol, chain: position.chain, ...gatedResult, executed: false })
            continue
        }

        let result
        try {
            if (action.killSwitch)           result = await killPosition(position, action.reason, !EXECUTE)
            else if (action.type === 'OOR_ALERT')    result = { success: true, action: 'OOR_ALERT', noop: true, reason: action.reason }
            else if (action.type === 'CLOSE_REOPEN') result = await closeAndReopen(position, !EXECUTE)
            else if (action.type === 'CLAIM_FEES')   result = await claimFees(position, !EXECUTE)
            else if (action.type === 'DELEVERAGE')   result = await deleverage(position, action.currentHf || 1.0, !EXECUTE)
            else { warn(`Unknown action: ${action.type}`); continue }
            if (action.type === 'OOR_ALERT') log(`OOR_ALERT (notify-only, no on-chain action) — ${action.positionId}: ${action.reason}`)
        } catch(e) {
            warn(`Action ${action.type} for ${action.positionId} threw: ${e.message}`)
            result = { success: false, error: e.message }
        }
        results.push({ positionId: action.positionId, ...result })
        appendLog({ positionId: action.positionId, symbol: position.symbol, chain: position.chain, ...result, executed: EXECUTE })
    }

    const failedKill = results.some(r => r.action === 'KILL' && !r.success)
    if (EXECUTE && results.some(r => r.success) && !pendingConfirmation) {
        updatePositionsState(results)
        // A failed KILL keeps the signal so the next cycle retries it.
        if (!failedKill) { fs.unlinkSync(SIGNAL_PATH); log('Cleared lp-rebalance-signal.json') }
        else log('Signal retained — a KILL failed and will be retried next cycle.')
        const store = loadJson(POSITIONS_PATH)
        const killedBase = results.some(r => r.action === 'KILL' && r.success &&
            (store?.closedPositions || []).some(c => c.id === r.positionId && c.chain === 'base'))
        if (killedBase) closeOrphanedHedge()
    } else if (pendingConfirmation) {
        log('Signal retained — a confirm-gated KILL is pending. Re-run with --confirm-kill to execute, or it will refresh next monitor cycle.')
    }

    const ok = results.filter(r => r.success).length
    const err = results.filter(r => !r.success).length
    log(`Summary: ${ok} succeeded, ${err} failed out of ${results.length} actions`)

    if (EXECUTE && results.length > 0) {
        sendTelegram(
            `🔄 <b>[LP_REBALANCER]</b> ${ok}/${results.length} actions\n` +
            results.map(r => `${r.success ? '✅' : '❌'} ${r.positionId} → ${r.action || 'error'}`).join('\n')
        )
    }

    if (err > 0 && ok === 0) process.exit(1)
}

main().catch(err => {
    console.error('[rebalancer] Fatal:', err.message)
    sendTelegram(`💥 [LP_REBALANCER] Fatal error: ${err.message}`)
    process.exit(1)
})
