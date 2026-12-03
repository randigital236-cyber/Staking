// ============================================================
// verifyTransaction.js — v4 (2026 redesign)
// Real BSC (BEP20) USDT deposit verification + safe crediting
// ============================================================
// Same public functions as v3 (deposit.js keeps working):
//   completeDeposit, cleanupStaleLocks, checkPendingVerifications,
//   verifyTransaction, checkDuplicateTransaction, processDeposit, amountsMatch
//
// FIXES in v4
// 1. Any amount works (1 USDT, 0.10 USDT, 1.10 USDT ...). There is no
//    minimum. The amount credited is ALWAYS the exact amount from the
//    blockchain, never the number typed by the user.
// 2. "Transaction not found" false errors: the receipt is now checked on
//    every RPC node before saying "not found" (one slow node was enough
//    to fail a real deposit). A transaction still in the mempool is
//    treated as PENDING and polled, not failed.
// 3. Stuck pending deposits: after a page refresh the resume could not
//    get its own lock for up to 10 minutes. Locks now have a heartbeat;
//    the same user can take over a silent lock after 45 seconds.
// 4. Several USDT transfers to our deposit address inside ONE
//    transaction are now added together (some exchanges batch them).
// 5. Crediting is ONE atomic write: Deposit Wallet + the transaction
//    record + the usedTransactions entry together (all or nothing).
//    The transaction ID is fixed per hash (dep_<txHash>), so the same
//    deposit can never be credited twice, even after a network drop.
//    (Old version downloaded the WHOLE user record to credit a deposit.)
// 6. ethers v6 providers are created with a fixed network (chain 56):
//    no endless "failed to detect network" retries in the background.
// 7. Anti-fake: the TX must be a successful USDT (contract from wallet.js)
//    Transfer TO our deposit address, with enough confirmations, and a
//    hash can be used once only. A TX older than the user's account
//    (minus 1 day) is rejected, so old public deposits of other people
//    cannot be claimed by a new account.
// 8. depositHistory write removed (rules allow only admins, so it always
//    failed for users).
//
// IMPORTANT (honest limit): this code runs in the user's browser. It
// blocks mistakes and normal cheating, but a skilled attacker could still
// write to the database directly. Only server code (Cloud Functions) can
// make deposits 100% tamper-proof. Firebase rules will be tightened in
// the rules step to reduce this risk.
// ============================================================

import { ethers } from "https://cdnjs.cloudflare.com/ajax/libs/ethers/6.7.0/ethers.min.js";
import { WALLET_CONFIG } from "./wallet.js";
import {
    db, ref, get, update, runTransaction, remove, query, orderByChild, equalTo, increment
} from "./firebase.js";

const ERC20_ABI = ["event Transfer(address indexed from, address indexed to, uint256 value)"];
const IFACE = new ethers.Interface(ERC20_ABI);
const USDT = WALLET_CONFIG.USDT_CONTRACT.toLowerCase();
const DEPOSIT_TO = WALLET_CONFIG.DEPOSIT_WALLET.toLowerCase();
const DECIMALS = WALLET_CONFIG.USDT_DECIMALS || 18;
const CHAIN_ID = WALLET_CONFIG.CHAIN_ID || 56;
const HEARTBEAT_TIMEOUT = WALLET_CONFIG.LOCK_HEARTBEAT_TIMEOUT || 45000;
const MAX_TX_AGE_BEFORE_ACCOUNT_MS = 24 * 60 * 60 * 1000;

const activeVerifications = new Map();
const NETWORK = ethers.Network.from(CHAIN_ID);
let providerCache = null;

// ============================================================
// AMOUNT HELPERS
// ============================================================
const RELATIVE_TOLERANCE = 0.0001;  // 0.01 %
const ABSOLUTE_TOLERANCE = 0.001;   // 0.001 USDT

export function amountsMatch(userAmount, chainAmount) {
    const a = Number(userAmount);
    const b = Number(chainAmount);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return false;
    return Math.abs(a - b) <= Math.max(b * RELATIVE_TOLERANCE, ABSOLUTE_TOLERANCE);
}

// Exact decimal string → number with max 8 decimals (no float noise like 0.30000000000000004)
function toAmount(rawBigInt) {
    const s = ethers.formatUnits(rawBigInt, DECIMALS);
    const n = Number(s);
    return Math.round(n * 1e8) / 1e8;
}

function isValidHash(h) {
    return typeof h === 'string' && /^0x[a-f0-9]{64}$/.test(h);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function withTimeout(promise, ms, label) {
    return Promise.race([
        promise,
        new Promise((_, rej) => setTimeout(() => rej(new Error(`${label || 'RPC'} timeout`)), ms))
    ]);
}

// ============================================================
// RPC PROVIDERS (fixed network = no background retry storms)
// ============================================================
function makeProvider(url) {
    return new ethers.JsonRpcProvider(url, NETWORK, { staticNetwork: NETWORK, batchMaxCount: 1 });
}

function allProviders() {
    if (!providerCache) providerCache = WALLET_CONFIG.RPC_ENDPOINTS.map((url) => ({ url, p: makeProvider(url) }));
    return providerCache;
}

// Runs fn on each RPC until one gives a usable answer.
async function tryEachRpc(fn, accept = (v) => v !== null && v !== undefined) {
    let lastError = null;
    let gotNull = false;
    for (const { url, p } of allProviders()) {
        try {
            const v = await withTimeout(fn(p), WALLET_CONFIG.RPC_TIMEOUT, url);
            if (accept(v)) return { value: v, provider: p };
            gotNull = true;
        } catch (err) {
            lastError = err;
            console.warn(`RPC ${url} failed:`, err && err.message);
        }
    }
    if (gotNull) return { value: null, provider: null };
    throw new Error(`All RPC endpoints failed (network). Last error: ${lastError && lastError.message}`);
}

// ============================================================
// LOCKS (with heartbeat)
// ============================================================
async function acquireProcessingLock(txHash, uid, amount) {
    const lockRef = ref(db, `processingTransactions/${txHash}`);
    try {
        const result = await runTransaction(lockRef, (cur) => {
            const now = Date.now();
            const fresh = { uid, timestamp: now, heartbeat: now, status: 'processing', amount: Number(amount) || 0 };
            if (cur === null) return fresh;

            const beat = Number(cur.heartbeat || cur.timestamp || 0);
            const age = now - beat;
            if (cur.uid === uid) {
                // Our own lock: take over if it went silent (page refresh / closed tab)
                if (age > HEARTBEAT_TIMEOUT) return { ...fresh, amount: Number(amount) || Number(cur.amount) || 0, timestamp: Number(cur.timestamp) || now };
                return; // still active in another tab
            }
            // Someone else's lock: only if completely stale
            if (now - Number(cur.timestamp || 0) > WALLET_CONFIG.STALE_LOCK_TIMEOUT && age > HEARTBEAT_TIMEOUT) return fresh;
            return;
        });
        return result.committed;
    } catch (error) {
        console.error('Error acquiring processing lock:', error);
        return false;
    }
}

async function heartbeatLock(txHash, uid) {
    try {
        const lockRef = ref(db, `processingTransactions/${txHash}`);
        const res = await runTransaction(lockRef, (cur) => {
            if (!cur || cur.uid !== uid) return; // lost / not ours
            cur.heartbeat = Date.now();
            return cur;
        });
        return res.committed;
    } catch (_) {
        return true; // network blip: keep polling, the next beat will tell
    }
}

async function releaseProcessingLock(txHash) {
    try {
        await remove(ref(db, `processingTransactions/${txHash}`));
        return true;
    } catch (error) {
        console.error('Error releasing processing lock:', error);
        return false;
    }
}

// ============================================================
// DUPLICATE CHECK
// ============================================================
export async function checkDuplicateTransaction(txHash) {
    try {
        const snap = await get(ref(db, `usedTransactions/${txHash}`));
        if (snap.exists()) return { isDuplicate: true, data: snap.val() };
        return { isDuplicate: false };
    } catch (error) {
        console.error('Error checking duplicate:', error);
        // Do not pretend it is unused: the atomic claim later is the real guard
        return { isDuplicate: false, checkFailed: true };
    }
}

// ============================================================
// PARSE USDT TRANSFERS TO OUR DEPOSIT ADDRESS
// ============================================================
function parseTransfers(receipt) {
    let total = 0n;
    let from = null;
    let count = 0;
    let firstOther = null;

    for (const log of (receipt.logs || [])) {
        if (!log.address || log.address.toLowerCase() !== USDT) continue;
        let parsed = null;
        try { parsed = IFACE.parseLog({ topics: log.topics, data: log.data }); } catch (_) { continue; }
        if (!parsed || parsed.name !== 'Transfer') continue;

        const to = String(parsed.args.to || '').toLowerCase();
        if (to === DEPOSIT_TO) {
            total += BigInt(parsed.args.value);
            count++;
            if (!from) from = parsed.args.from;
        } else if (!firstOther) {
            firstOther = { to: parsed.args.to };
        }
    }
    return { total, count, from, firstOther };
}

// ============================================================
// VERIFY ON BLOCKCHAIN
// ============================================================
export async function verifyTransaction(txHash, expectedAmount, opts = {}) {
    if (!isValidHash(txHash)) {
        return { success: false, error: 'Invalid transaction hash. Please check the hash.' };
    }
    if (activeVerifications.has(txHash)) {
        return { success: false, error: 'This transaction is already being verified. Please wait.' };
    }
    activeVerifications.set(txHash, Date.now());

    try {
        // 1. Receipt: ask every RPC before saying "not found"
        let { value: receipt } = await tryEachRpc((p) => p.getTransactionReceipt(txHash));

        if (!receipt) {
            // Maybe still in the mempool → pending, not failed
            const { value: tx } = await tryEachRpc((p) => p.getTransaction(txHash)).catch(() => ({ value: null }));
            if (tx) {
                return {
                    success: false, pending: true, confirmations: 0, currentBlock: null, blockNumber: null,
                    error: `Waiting for confirmations... (0/${WALLET_CONFIG.MIN_CONFIRMATIONS})`
                };
            }
            return { success: false, error: 'Transaction not found. Please check the hash, or try again in 1-2 minutes.' };
        }

        if (Number(receipt.status) !== 1) {
            return { success: false, error: 'Transaction failed on blockchain. This transaction failed on BSC.' };
        }

        // 2. USDT transfer(s) to our deposit address
        const parsed = parseTransfers(receipt);
        if (parsed.count === 0) {
            const hasUsdt = (receipt.logs || []).some((l) => l.address && l.address.toLowerCase() === USDT);
            if (hasUsdt && parsed.firstOther) {
                return { success: false, error: `Wrong receiver wallet. Expected ${WALLET_CONFIG.DEPOSIT_WALLET} but got ${parsed.firstOther.to}.` };
            }
            const anyTransfer = (receipt.logs || []).some((l) => l.topics && l.topics[0] === IFACE.getEvent('Transfer').topicHash);
            if (anyTransfer) {
                return { success: false, error: `Invalid token. Expected USDT (${WALLET_CONFIG.USDT_CONTRACT}). Only USDT (BEP20) deposits are accepted.` };
            }
            return { success: false, error: 'No USDT transfer found in this transaction. Use the TXID of your USDT (BEP20) transfer.' };
        }

        const actualAmount = toAmount(parsed.total);
        if (!(actualAmount > 0)) {
            return { success: false, error: 'No USDT transfer found in this transaction (amount is zero).' };
        }

        // 3. Amount check (user must confirm the real amount)
        if (expectedAmount && Number(expectedAmount) > 0 && !amountsMatch(expectedAmount, actualAmount)) {
            return {
                success: false,
                error: `Amount mismatch. You entered ${Number(expectedAmount)} USDT but blockchain shows ${actualAmount} USDT.`,
                amountMismatch: true,
                blockchainAmount: actualAmount,
                userAmount: Number(expectedAmount)
            };
        }

        // 4. Not older than the account (stops claiming other people's old public deposits)
        if (opts.accountCreatedAt && Number(opts.accountCreatedAt) > 0) {
            try {
                const { value: block } = await tryEachRpc((p) => p.getBlock(receipt.blockNumber));
                const blockMs = block && block.timestamp ? Number(block.timestamp) * 1000 : 0;
                if (blockMs > 0 && blockMs < Number(opts.accountCreatedAt) - MAX_TX_AGE_BEFORE_ACCOUNT_MS) {
                    return { success: false, error: 'This transaction is older than your account and cannot be claimed. Please contact support if this is your deposit.' };
                }
            } catch (_) { /* block time unavailable: skip this extra check */ }
        }

        // 5. Confirmations (use the highest block seen)
        const { value: currentBlock } = await tryEachRpc((p) => p.getBlockNumber(), (v) => Number(v) > 0);
        const confirmations = Math.max(0, Number(currentBlock) - Number(receipt.blockNumber));
        if (confirmations < WALLET_CONFIG.MIN_CONFIRMATIONS) {
            return {
                success: false, pending: true, confirmations, currentBlock: Number(currentBlock), blockNumber: Number(receipt.blockNumber),
                blockchainAmount: actualAmount,
                error: `Waiting for confirmations... (${confirmations}/${WALLET_CONFIG.MIN_CONFIRMATIONS})`
            };
        }

        return {
            success: true,
            verified: true,
            receipt: {
                blockNumber: Number(receipt.blockNumber),
                confirmations,
                from: parsed.from,
                to: WALLET_CONFIG.DEPOSIT_WALLET,
                amount: actualAmount,
                transfers: parsed.count,
                tokenContract: WALLET_CONFIG.USDT_CONTRACT,
                txHash,
                blockHash: receipt.blockHash,
                status: Number(receipt.status)
            }
        };
    } catch (error) {
        console.error('Verification error:', error);
        return { success: false, error: `Network error while verifying (RPC). ${error.message || ''}`.trim(), retryable: true };
    } finally {
        activeVerifications.delete(txHash);
    }
}

// ============================================================
// CREDIT DEPOSIT (claim + ONE atomic write)
// ============================================================
export async function processDeposit(uid, txHash, amount, receipt) {
    const finalAmount = Number(receipt && receipt.amount);
    if (!(finalAmount > 0)) throw new Error('Invalid blockchain amount');

    const usedRef = ref(db, `usedTransactions/${txHash}`);
    const depTxId = `dep_${txHash}`;
    const userTxPath = `users/${uid}/transactions/${depTxId}`;

    // STEP 1: claim the hash (or resume our own earlier claim)
    let claimState = null;
    const claim = await runTransaction(usedRef, (cur) => {
        claimState = null;
        if (cur === null) {
            return { uid, amount: finalAmount, timestamp: Date.now(), blockNumber: receipt.blockNumber, status: 'claimed' };
        }
        if (cur.uid === uid && cur.status === 'claimed') { claimState = 'resume'; return cur; }
        claimState = cur.uid === uid && cur.status === 'completed' ? 'mine-done' : 'other';
        return; // abort
    });

    if (!claim.committed) {
        if (claimState === 'mine-done') {
            return { success: false, error: 'This transaction was already credited to your account.', alreadyCredited: true };
        }
        return { success: false, error: 'This transaction hash has already been used. Duplicate deposits are not allowed.' };
    }

    // STEP 2: if a previous attempt already credited (network dropped after the write), just finish
    const existing = await get(ref(db, userTxPath));
    if (existing.exists()) {
        await update(usedRef, { status: 'completed', completedAt: Date.now() }).catch(() => {});
        const bal = await get(ref(db, `users/${uid}/depositWallet`));
        return { success: true, alreadyCredited: true, newBalance: Number(bal.val()) || 0, amountCredited: Number(existing.val().amount) || finalAmount, blockNumber: receipt.blockNumber };
    }

    // STEP 3: ONE atomic write (wallet + record + used-hash status)
    const now = Date.now();
    const record = {
        type: 'deposit',
        status: 'success',
        amount: finalAmount,
        currency: 'USDT',
        txHash,
        txId: depTxId,
        blockNumber: receipt.blockNumber,
        from: receipt.from || null,
        to: receipt.to,
        tokenContract: receipt.tokenContract,
        confirmations: receipt.confirmations,
        transfers: receipt.transfers || 1,
        network: 'BEP20',
        timestamp: now,
        date: new Date(now).toDateString(),
        description: `Deposit of ${finalAmount} USDT verified on blockchain`
    };
    try {
        await update(ref(db), {
            [`users/${uid}/depositWallet`]: increment(finalAmount),
            [userTxPath]: record,
            [`usedTransactions/${txHash}/status`]: 'completed',
            [`usedTransactions/${txHash}/completedAt`]: now,
            [`usedTransactions/${txHash}/amount`]: finalAmount,
            [`usedTransactions/${txHash}/userTxId`]: depTxId
        });
    } catch (error) {
        // Write rejected / failed: release OUR claim so the user can retry
        try {
            const s = await get(usedRef);
            if (s.exists() && s.val().uid === uid && s.val().status === 'claimed') {
                const already = await get(ref(db, userTxPath));
                if (!already.exists()) await remove(usedRef);
            }
        } catch (_) { /* claim stays 'claimed' by this user = resumable next time */ }
        throw error;
    }

    const bal = await get(ref(db, `users/${uid}/depositWallet`));
    return { success: true, newBalance: Number(bal.val()) || 0, amountCredited: finalAmount, blockNumber: receipt.blockNumber };
}

// ============================================================
// COMPLETE DEPOSIT FLOW (same callbacks as before)
// ============================================================
async function readCreatedAt(uid) {
    try {
        const s = await get(ref(db, `users/${uid}/createdAt`));
        return Number(s.val()) || 0;
    } catch (_) { return 0; }
}

export async function completeDeposit(uid, txHash, amount, onPending, onSuccess, onError) {
    txHash = String(txHash || '').trim().toLowerCase();
    if (!isValidHash(txHash)) {
        return { success: false, error: 'Invalid transaction hash. Please check the hash.' };
    }

    try {
        // STEP 1: already used?
        const dup = await checkDuplicateTransaction(txHash);
        if (dup.isDuplicate) {
            const d = dup.data || {};
            if (d.uid === uid && d.status === 'completed') {
                return { success: false, error: 'This transaction was already credited to your account.', alreadyCredited: true };
            }
            if (!(d.uid === uid && d.status === 'claimed')) {
                return { success: false, error: 'This transaction hash has already been used. Duplicate deposits are not allowed.' };
            }
            // our own unfinished claim → continue and finish it
        }

        // STEP 2: lock
        const lockAcquired = await acquireProcessingLock(txHash, uid, amount);
        if (!lockAcquired) {
            return { success: false, error: 'This transaction is already being processed. Please wait.' };
        }

        const createdAt = await readCreatedAt(uid);

        try {
            const verification = await verifyTransaction(txHash, amount, { accountCreatedAt: createdAt });

            if (verification.amountMismatch) { await releaseProcessingLock(txHash); return verification; }

            if (verification.pending) {
                if (onPending) onPending(verification.confirmations, verification.currentBlock, verification.blockNumber);
                const pollingResult = await startAutoPolling(uid, txHash, amount, createdAt, onPending, onSuccess, onError);
                if (!pollingResult.lockLost) await releaseProcessingLock(txHash);
                return pollingResult;
            }

            if (!verification.success) { await releaseProcessingLock(txHash); return verification; }

            try {
                const result = await processDeposit(uid, txHash, amount, verification.receipt);
                await releaseProcessingLock(txHash);
                if (result.success && onSuccess) onSuccess(result.newBalance, result.amountCredited, result.blockNumber);
                return result;
            } catch (error) {
                await releaseProcessingLock(txHash);
                return { success: false, error: (error && error.message) || 'Failed to process deposit. Please try again.' };
            }
        } catch (error) {
            await releaseProcessingLock(txHash);
            throw error;
        }
    } catch (error) {
        console.error('Complete deposit error:', error);
        return { success: false, error: (error && error.message) || 'Failed to complete deposit' };
    }
}

// ============================================================
// AUTO-POLLING (heartbeat keeps the lock alive)
// ============================================================
async function startAutoPolling(uid, txHash, amount, createdAt, onPending, onSuccess, onError) {
    let attempts = 0;
    let rpcErrors = 0;

    while (attempts < WALLET_CONFIG.MAX_POLLING_ATTEMPTS) {
        await sleep(WALLET_CONFIG.POLLING_INTERVAL);
        attempts++;

        const stillMine = await heartbeatLock(txHash, uid);
        if (!stillMine) {
            return { success: false, error: 'Verification moved to another tab or was interrupted. Please refresh this page.', lockLost: true };
        }

        const verification = await verifyTransaction(txHash, amount, { accountCreatedAt: createdAt });

        if (verification.amountMismatch) return verification;

        if (verification.pending) {
            rpcErrors = 0;
            if (onPending) onPending(verification.confirmations, verification.currentBlock, verification.blockNumber);
            continue;
        }

        if (!verification.success) {
            // Temporary RPC problems: keep trying a few times instead of failing the deposit
            if (verification.retryable && rpcErrors < 5) { rpcErrors++; continue; }
            return verification;
        }

        try {
            const result = await processDeposit(uid, txHash, amount, verification.receipt);
            if (result.success && onSuccess) onSuccess(result.newBalance, result.amountCredited, result.blockNumber);
            return result;
        } catch (error) {
            return { success: false, error: (error && error.message) || 'Failed to process deposit' };
        }
    }

    return {
        success: false, pending: true,
        error: 'Still waiting for confirmations. Please try again later - verification resumes when you reopen the Deposit page.'
    };
}

// ============================================================
// CLEANUP / RESUME (only the current user's locks)
// ============================================================
async function readMyLocks(uid) {
    // Indexed query on uid (add ".indexOn": ["uid"] to processingTransactions in the rules)
    const snap = await get(query(ref(db, 'processingTransactions'), orderByChild('uid'), equalTo(uid)));
    return snap.exists() ? snap.val() : {};
}

export async function cleanupStaleLocks(uid) {
    if (!uid) return; // old callers without uid: nothing to do (resume handles own locks)
    try {
        const locks = await readMyLocks(uid);
        const now = Date.now();
        for (const [txHash, lock] of Object.entries(locks)) {
            if (lock && now - Number(lock.timestamp || 0) > WALLET_CONFIG.STALE_LOCK_TIMEOUT &&
                now - Number(lock.heartbeat || lock.timestamp || 0) > HEARTBEAT_TIMEOUT) {
                await remove(ref(db, `processingTransactions/${txHash}`)).catch(() => {});
            }
        }
    } catch (error) {
        console.error('Error cleaning up stale locks:', error);
    }
}

export async function checkPendingVerifications(uid) {
    try {
        const locks = await readMyLocks(uid);
        const pending = [];
        const now = Date.now();
        for (const [txHash, lockData] of Object.entries(locks)) {
            if (!lockData || lockData.uid !== uid || !isValidHash(txHash)) continue;
            const used = await get(ref(db, `usedTransactions/${txHash}`));
            if (used.exists() && used.val().status === 'completed') {
                await remove(ref(db, `processingTransactions/${txHash}`)).catch(() => {});
                continue;
            }
            // Only resume locks that are not being actively processed in another tab
            if (now - Number(lockData.heartbeat || lockData.timestamp || 0) > HEARTBEAT_TIMEOUT) {
                pending.push({ txHash, lockData });
            }
        }
        return pending;
    } catch (error) {
        console.error('Error checking pending verifications:', error);
        return [];
    }
}
