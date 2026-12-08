// ============================================================
// RND STAKING - SWAP.JS (v4, Cloud Functions)
// ============================================================
// v4 (8 Dec 2026): the swap is done by the SERVER (Cloud Function swapRnd).
//   The server reads the live PancakeSwap rate itself (admin rate as
//   fallback). If it moved more than 2% from the rate you saw, you are
//   asked to confirm the new rate. RND debit + Swap Wallet credit + record
//   in one write; the same request ID on a retry → never swapped twice.
//   Same design, same rate display, same Swap Wallet.
// ============================================================
// NEW RULE: every swap credits the new SWAP WALLET (users/{uid}/swapWallet).
// It no longer credits Deposit Wallet or Referral Wallet.
//
// What changed vs. v2:
// - Destination is fixed to swapWallet (USDT only).
// - ONE atomic write: RND deducted + Swap Wallet credited + transaction
//   saved together (all or nothing). The database rules reject any write
//   that would make rndWallet negative, so two tabs / double clicks can
//   never spend the same RND twice.
// - Rate: same PancakeSwap V3 quoter (same contracts and fee tiers).
//   If the live rate fails, the admin rate (settings/rate) is used and
//   clearly marked. The old hard-coded fallback of $0.95 is REMOVED -
//   if no rate is available, swapping is disabled.
// - The rate is refreshed before locking if it is older than 90 seconds.
// - Firebase cost: no more full user downloads or a listener on the
//   whole user record. Only rndWallet + swapWallet are listened to.
// - In-page confirmation dialog instead of a browser popup.
// - Same app shell (sidebar / mobile menu) as the dashboard.
// ============================================================

import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signOut } from "firebase/auth";
import { getDatabase, ref, get, onValue, update, increment } from "firebase/database";
import { getFunctions, httpsCallable } from "firebase/functions";
import { ethers } from "https://cdn.jsdelivr.net/npm/ethers@5.7.2/dist/ethers.esm.min.js";

// ============================================================
// FIREBASE CONFIG (unchanged)
// ============================================================
const firebaseConfig = {
    apiKey: "AIzaSyAz-TLmOhiy-_vHHmIjW8gyIOqTR_PT9o0",
    authDomain: "rnd2-70080.firebaseapp.com",
    databaseURL: "https://rnd2-70080-default-rtdb.asia-southeast1.firebasedatabase.app",
    projectId: "rnd2-70080",
    storageBucket: "rnd2-70080.firebasestorage.app",
    messagingSenderId: "468625887938",
    appId: "1:468625887938:web:5cb4ddbcf31b6fc0a4615b",
    measurementId: "G-ELVJD5NQKB"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);
const fns = getFunctions(app, 'asia-southeast1');

// ============================================================
// CONSTANTS (contracts unchanged)
// ============================================================
const DEST_WALLET = 'swapWallet';
const DEST_CURRENCY = 'USDT';
const RATE_REFRESH_MS = 30000;
const RATE_MAX_AGE_MS = 90000;
const TIMEZONE = 'Asia/Kolkata';

const BSC_RPCS = [
    "https://bsc-dataseed.binance.org/",
    "https://bsc-dataseed1.defibit.io/",
    "https://bsc-dataseed1.ninicoin.io/",
    "https://rpc.ankr.com/bsc",
    "https://bsc.publicnode.com"
];
const QUOTER_V2 = "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997";
const RND_TOKEN = "0xcF1FbF18bE9202865bcf88E6349B9D207F75942d";
const USDT_TOKEN = "0x55d398326f99059fF775485246999027B3197955";
const WBNB_TOKEN = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
const FEE_TIERS = [100, 500, 2500, 10000];

// ============================================================
// STATE
// ============================================================
let currentUserId = null;
let serverOffset = 0;
let liveRate = 0;
let rateReady = false;
let isFallbackRate = false;
let rateFetchedAt = 0;
let rateFetchSeq = 0;
let walletReady = false;
let isConnected = true;
let rndBalance = 0;
let swapBalance = 0;
let swapInProgress = false;
let uiInitialized = false;
let rateTimer = null;
let liveUnsubs = [];
let cachedProvider = null;
let pending = null; // locked swap waiting for confirmation

// ============================================================
// HELPERS
// ============================================================
const $ = (id) => document.getElementById(id);
function setText(id, text) { const el = $(id); if (el) el.textContent = text; }

function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function roundTo(value, precision) {
    const f = Math.pow(10, precision);
    return Math.round((num(value) + Number.EPSILON) * f) / f;
}
function floorTo(value, precision) {
    const f = Math.pow(10, precision);
    return Math.floor(num(value) * f + 1e-9) / f;
}
const fmt = (v, dp) => num(v).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
const fmtRnd = (n) => fmt(n, 4) + ' RND';
const fmtUsdt = (n) => fmt(n, 2) + ' ' + DEST_CURRENCY;

function serverNow() { return Date.now() + serverOffset; }
function todayKey() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(serverNow()));
}

function generateTxId() {
    const rand = (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
        : Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 8);
    return 'swap_' + Date.now() + '_' + rand;
}

function showToast(message, type = 'success') {
    const container = $('toastContainer');
    if (!container) return;
    const icons = {
        success: 'bi-check-circle-fill text-success',
        error: 'bi-exclamation-triangle-fill text-danger',
        info: 'bi-info-circle-fill text-info',
        warning: 'bi-exclamation-circle-fill text-warning'
    };
    const kind = icons[type] ? type : 'info';
    const toast = document.createElement('div');
    toast.className = `toast-custom ${kind}`;
    toast.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    const icon = document.createElement('i');
    icon.className = 'bi ' + icons[kind];
    const text = document.createElement('span');
    text.className = 'toast-msg';
    text.textContent = String(message);
    toast.append(icon, text);
    while (container.children.length >= 3) container.firstElementChild.remove();
    container.appendChild(toast);
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateX(30px)';
        setTimeout(() => toast.remove(), 300);
    }, 4500);
}

function isOnline() {
    return typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
}

async function readSmall(path) {
    const snap = await get(ref(db, path));
    return snap.exists() ? snap.val() : null;
}

function initServerOffset() {
    return new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        const off = onValue(ref(db, '.info/serverTimeOffset'), (snap) => {
            serverOffset = num(snap.val());
            finish();
            setTimeout(() => { try { off(); } catch (_) { /* ignore */ } }, 0);
        }, finish);
        setTimeout(finish, 4000);
    });
}

// ============================================================
// APP SHELL (sidebar / menu / logout / connection)
// ============================================================
const sidebarPanel = $('sidebarPanel');
const sidebarOverlay = $('sidebarOverlay');
const sidebarToggle = $('sidebarToggle');
function openSidebar() {
    sidebarPanel?.classList.add('open');
    sidebarOverlay?.classList.add('active');
    sidebarToggle?.setAttribute('aria-expanded', 'true');
    document.body.style.overflow = 'hidden';
}
function closeSidebar() {
    sidebarPanel?.classList.remove('open');
    sidebarOverlay?.classList.remove('active');
    sidebarToggle?.setAttribute('aria-expanded', 'false');
    document.body.style.overflow = '';
}
sidebarToggle?.addEventListener('click', openSidebar);
$('bottomMenuBtn')?.addEventListener('click', openSidebar);
$('sidebarClose')?.addEventListener('click', closeSidebar);
sidebarOverlay?.addEventListener('click', closeSidebar);
window.addEventListener('resize', () => { if (window.innerWidth > 991) closeSidebar(); });
$('logoutBtnSidebar')?.addEventListener('click', async (e) => {
    e.preventDefault();
    detachLive();
    try { await signOut(auth); } catch (_) { /* ignore */ }
    window.location.replace('login.html');
});

onValue(ref(db, '.info/connected'), (snap) => {
    isConnected = snap.val() === true;
    const el = $('liveIndicator');
    if (el) {
        el.classList.toggle('offline', !isConnected);
        const t = el.querySelector('.live-text');
        if (t) t.textContent = isConnected ? 'Live' : 'Offline';
    }
    refreshButtonState();
});
window.addEventListener('online', refreshButtonState);
window.addEventListener('offline', refreshButtonState);

// ============================================================
// VALIDATION
// ============================================================
function validateAmount(raw) {
    if (raw === '' || raw === null || raw === undefined) return { ok: false, amount: 0, error: null };
    const amount = parseFloat(raw);
    if (!isFinite(amount) || amount <= 0) return { ok: false, amount: 0, error: 'Enter a valid amount' };
    if (Math.abs(roundTo(amount, 4) - amount) > 1e-9) return { ok: false, amount, error: 'Maximum 4 decimals allowed' };
    if (rateReady && roundTo(amount * liveRate, 2) < 0.01) return { ok: false, amount, error: 'Amount too small (minimum 0.01 USDT)' };
    if (walletReady && amount > rndBalance + 1e-9) return { ok: false, amount, error: 'Insufficient RND balance' };
    return { ok: true, amount: roundTo(amount, 4), error: null };
}

// ============================================================
// LIVE RATE (PancakeSwap V3 quoter, same as before)
// ============================================================
async function getHealthyProvider() {
    if (cachedProvider) {
        try {
            const bn = await Promise.race([
                cachedProvider.getBlockNumber(),
                new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000))
            ]);
            if (bn > 0) return cachedProvider;
        } catch (_) { cachedProvider = null; }
    }
    for (const rpc of BSC_RPCS) {
        try {
            const p = new ethers.providers.StaticJsonRpcProvider(rpc, 56);
            const blockNum = await Promise.race([
                p.getBlockNumber(),
                new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000))
            ]);
            if (blockNum > 0) { cachedProvider = p; return p; }
        } catch (_) { /* next RPC */ }
    }
    throw new Error('All RPCs failed');
}

async function quoteFromPancake() {
    const provider = await getHealthyProvider();
    const quoterAbi = [
        "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) external returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)"
    ];
    const quoter = new ethers.Contract(QUOTER_V2, quoterAbi, provider);
    const amountIn = ethers.utils.parseUnits("1", 18);

    // Direct RND → USDT
    for (const fee of FEE_TIERS) {
        try {
            const r = await quoter.callStatic.quoteExactInputSingle({ tokenIn: RND_TOKEN, tokenOut: USDT_TOKEN, amountIn, fee, sqrtPriceLimitX96: 0 });
            if (r.amountOut.gt(0)) return parseFloat(ethers.utils.formatUnits(r.amountOut, 18));
        } catch (_) { /* next fee */ }
    }
    // RND → WBNB → USDT
    for (const fee of FEE_TIERS) {
        try {
            const r1 = await quoter.callStatic.quoteExactInputSingle({ tokenIn: RND_TOKEN, tokenOut: WBNB_TOKEN, amountIn, fee, sqrtPriceLimitX96: 0 });
            if (r1.amountOut.gt(0)) {
                const r2 = await quoter.callStatic.quoteExactInputSingle({ tokenIn: WBNB_TOKEN, tokenOut: USDT_TOKEN, amountIn: r1.amountOut, fee: 500, sqrtPriceLimitX96: 0 });
                const v = parseFloat(ethers.utils.formatUnits(r2.amountOut, 18));
                if (v > 0) return v;
            }
        } catch (_) { /* next fee */ }
    }
    throw new Error('No pool found');
}

async function fetchLiveRate() {
    const mySeq = ++rateFetchSeq;
    try {
        const rate = await quoteFromPancake();
        if (mySeq !== rateFetchSeq) return rateReady;
        if (rate > 0 && isFinite(rate)) {
            liveRate = rate;
            rateReady = true;
            isFallbackRate = false;
            rateFetchedAt = Date.now();
            return true;
        }
        throw new Error('Invalid rate');
    } catch (err) {
        console.warn('PancakeSwap rate failed, trying admin rate:', err && err.message);
        try {
            const val = num(await readSmall('settings/rate'));
            if (mySeq !== rateFetchSeq) return rateReady;
            if (val > 0) {
                liveRate = val;
                rateReady = true;
                isFallbackRate = true;
                rateFetchedAt = Date.now();
                return true;
            }
        } catch (_) { /* no rate */ }
        if (mySeq !== rateFetchSeq) return rateReady;
        // No safe rate → disable swapping (old code used a fixed $0.95 here)
        liveRate = 0;
        rateReady = false;
        isFallbackRate = false;
        return false;
    }
}

// ============================================================
// UI
// ============================================================
function refreshButtonState() {
    const btn = $('swapBtn');
    if (!btn) return;
    if (swapInProgress) {
        btn.disabled = true;
        btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> Swapping...';
        return;
    }
    if (pending) {
        btn.disabled = true;
        btn.innerHTML = '<i class="bi bi-lock-fill"></i> Rate locked - confirm';
        return;
    }
    const check = validateAmount($('swapAmount')?.value || '');
    const online = isConnected && isOnline();
    btn.disabled = !(rateReady && walletReady && online && check.ok);
    if (!rateReady) btn.innerHTML = '<i class="bi bi-hourglass-split"></i> Waiting for rate...';
    else if (!online) btn.innerHTML = '<i class="bi bi-wifi-off"></i> Offline';
    else btn.innerHTML = '<i class="bi bi-arrow-left-right"></i> Swap Now';
}

function updateRatePreview() {
    const raw = $('swapAmount')?.value || '';
    const check = validateAmount(raw);

    if (rateReady) {
        setText('liveRate', '$' + liveRate.toFixed(4) + ' per RND');
        setText('rateChipValue', '1 RND = $' + liveRate.toFixed(4));
        setText('rateSource', isFallbackRate ? 'Admin rate (estimated)' : 'PancakeSwap live');
    } else {
        setText('liveRate', '--');
        setText('rateSource', 'Unavailable');
    }
    const warn = $('rateWarning');
    if (warn) {
        const msg = !rateReady ? 'Live rate is not available right now. Swapping is paused - please try again shortly.'
            : isFallbackRate ? 'Live rate unavailable - using the estimated admin rate.' : '';
        warn.textContent = msg;
        warn.style.display = msg ? 'block' : 'none';
    }

    const out = $('youReceive');
    if (check.ok && rateReady) {
        const receive = roundTo(check.amount * liveRate, 2);
        if (out) { out.textContent = fmt(receive, 2); out.classList.remove('muted'); }
        setText('youReceiveRow', fmtUsdt(receive));
    } else {
        if (out) { out.textContent = '0.00'; out.classList.add('muted'); }
        setText('youReceiveRow', '--');
    }

    const errEl = $('swapError');
    if (errEl) {
        errEl.textContent = check.error || '';
        errEl.style.display = check.error ? 'block' : 'none';
    }
    refreshButtonState();
}

function renderBalances() {
    setText('rndWalletValue', fmtRnd(rndBalance));
    setText('rndBalanceInline', fmt(rndBalance, 4));
    setText('swapWalletValue', fmtUsdt(swapBalance));
}

// ============================================================
// WALLET LISTENERS (2 tiny nodes only)
// ============================================================
function attachLive(uid) {
    detachLive();
    liveUnsubs.push(onValue(ref(db, `users/${uid}/rndWallet`), (s) => {
        rndBalance = roundTo(s.exists() ? s.val() : 0, 8);
        walletReady = true;
        renderBalances();
        updateRatePreview();
    }, (err) => console.warn('rndWallet listener:', err)));
    liveUnsubs.push(onValue(ref(db, `users/${uid}/swapWallet`), (s) => {
        swapBalance = roundTo(s.exists() ? s.val() : 0, 2);
        renderBalances();
    }, (err) => console.warn('swapWallet listener:', err)));
}
function detachLive() {
    liveUnsubs.forEach((off) => { try { off(); } catch (_) { /* ignore */ } });
    liveUnsubs = [];
}

// ============================================================
// CONFIRM DIALOG
// ============================================================
function openConfirm(p) {
    setText('cfSend', fmtRnd(p.amount));
    setText('cfRate', '$' + p.rate.toFixed(4) + ' per RND');
    setText('cfReceive', fmtUsdt(p.usdt));
    const w = $('cfWarning');
    if (w) {
        const msg = p.note || (p.fallback ? 'Estimated admin rate (live rate unavailable).' : '');
        w.textContent = msg;
        w.style.display = msg ? 'block' : 'none';
    }
    $('confirmModal')?.classList.add('open');
    $('cfConfirm')?.focus();
}
function closeConfirm() {
    $('confirmModal')?.classList.remove('open');
}
function cancelPending() {
    pending = null;
    closeConfirm();
    updateRatePreview();
}

// ============================================================
// STEP 1: LOCK RATE (on Swap Now)
// ============================================================
async function handleSwap() {
    if (swapInProgress || pending) return;
    if (!currentUserId) return showToast('Please login again.', 'error');
    if (!isOnline() || !isConnected) return showToast('No internet connection.', 'error');

    const check = validateAmount($('swapAmount')?.value || '');
    if (!check.ok) return showToast(check.error || 'Enter a valid amount', 'error');

    // Make sure the rate is fresh before locking it
    if (!rateReady || Date.now() - rateFetchedAt > RATE_MAX_AGE_MS) {
        const btn = $('swapBtn');
        if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> Updating rate...'; }
        await fetchLiveRate();
        updateRatePreview();
        if (!rateReady) return showToast('Swap rate unavailable. Please try again shortly.', 'error');
    }

    const usdt = roundTo(check.amount * liveRate, 2);
    if (usdt < 0.01) return showToast('Amount too small.', 'error');

    pending = { amount: check.amount, rate: liveRate, usdt, fallback: isFallbackRate, txId: generateTxId() };
    refreshButtonState();
    openConfirm(pending);
}

// ============================================================
// STEP 2: EXECUTE — on the SERVER (Cloud Function swapRnd)
// ============================================================
async function executeSwap() {
    if (!pending || swapInProgress) return;
    const p = pending;
    swapInProgress = true;
    closeConfirm();
    refreshButtonState();
    let keep = false;   // true → the confirm box opens again (same request ID)

    try {
        let r;
        try {
            r = (await httpsCallable(fns, 'swapRnd', { timeout: 70000 })({ amount: p.amount, expectedRate: p.rate, requestId: p.txId })).data || {};
        } catch (err) {
            console.error('swapRnd error:', err);
            const code = String(err && err.code || '');
            if (code.includes('permission-denied')) {
                showToast('Account banned.', 'error');
                setTimeout(() => window.location.replace('login.html'), 1500);
                return;
            }
            if (code.includes('aborted')) { showToast('Another request is still running. Please wait a few seconds.', 'warning'); return; }
            // network / timeout: the server may have done it — confirming again uses the SAME request ID
            p.note = 'Network problem. Press Confirm again — the swap will never happen twice.';
            keep = true;
            return;
        }

        if (r.rateChanged && num(r.rate) > 0) {
            // Live rate moved > 2% → show the new numbers and ask again
            liveRate = num(r.rate);
            rateReady = true; isFallbackRate = false; rateFetchedAt = Date.now();
            p.rate = liveRate;
            p.usdt = roundTo(p.amount * liveRate, 2);
            p.fallback = false;
            p.note = `The rate changed to $${liveRate.toFixed(4)}. Please confirm the new amount.`;
            keep = true;
            return;
        }
        if (!r.ok) { showToast(r.error || 'Swap failed. No balance was changed.', 'error'); return; }

        const usdt = num(r.usdt) || p.usdt;
        showToast(r.already
            ? 'This swap was already done. Nothing was swapped twice.'
            : `Swapped ${fmtRnd(num(r.amountIn) || p.amount)} → ${fmtUsdt(usdt)} to Swap Wallet`, 'success');
        if ($('swapAmount')) $('swapAmount').value = '';
    } catch (err) {
        console.error('Swap error:', err);
        showToast('Swap failed. No balance was changed. Please try again.', 'error');
    } finally {
        swapInProgress = false;
        if (keep) {
            pending = p;
            refreshButtonState();
            updateRatePreview();
            openConfirm(p);
        } else {
            pending = null;
            updateRatePreview();
        }
    }
}

// ============================================================
// UI INIT
// ============================================================
function initUI() {
    if (uiInitialized) return;
    uiInitialized = true;

    $('swapAmount')?.addEventListener('input', updateRatePreview);
    $('swapBtn')?.addEventListener('click', handleSwap);
    $('cfConfirm')?.addEventListener('click', executeSwap);
    $('cfCancel')?.addEventListener('click', cancelPending);
    $('confirmModal')?.addEventListener('click', (e) => { if (e.target.id === 'confirmModal' && !swapInProgress) cancelPending(); });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            if (pending && !swapInProgress) cancelPending();
            closeSidebar();
        }
    });
    $('maxBtn')?.addEventListener('click', () => {
        const input = $('swapAmount');
        if (!input) return;
        input.value = rndBalance > 0 ? floorTo(rndBalance, 4).toFixed(4) : '';
        updateRatePreview();
    });

    const refreshRate = async () => {
        if (swapInProgress || pending || document.hidden) return;
        await fetchLiveRate();
        updateRatePreview();
    };
    rateTimer = setInterval(refreshRate, RATE_REFRESH_MS);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshRate(); });
}

// ============================================================
// AUTH + INIT
// ============================================================
let started = false;
onAuthStateChanged(auth, async (user) => {
    if (!user) {
        detachLive();
        window.location.replace('login.html');
        return;
    }
    if (started) return;
    started = true;
    currentUserId = user.uid;

    try {
        await initServerOffset();
        const [banned, name] = await Promise.all([
            readSmall(`users/${user.uid}/banned`),
            readSmall(`users/${user.uid}/name`)
        ]);
        if (banned === true || banned === 'true') {
            showToast('Your account has been banned.', 'error');
            try { await signOut(auth); } catch (_) { /* ignore */ }
            setTimeout(() => window.location.replace('login.html'), 1500);
            return;
        }
        const display = name || user.displayName || 'User';
        setText('sidebarName', display);
        setText('sidebarUserId', 'ID: ' + user.uid);
        setText('sidebarAvatar', (String(display).trim().charAt(0) || 'U').toUpperCase());

        attachLive(user.uid);
        const rateOk = await fetchLiveRate();
        if (!rateOk) showToast('Swap rate unavailable right now.', 'error');
    } catch (err) {
        console.error('Init error:', err);
        showToast('Error loading. Please refresh.', 'error');
    }

    if ($('loadingState')) $('loadingState').hidden = true;
    if ($('swapFormCard')) $('swapFormCard').hidden = false;
    initUI();
    renderBalances();
    updateRatePreview();
});

// ============================================================
// CLEANUP
// ============================================================
window.addEventListener('pagehide', () => {
    if (rateTimer) { clearInterval(rateTimer); rateTimer = null; }
    detachLive();
});
window.addEventListener('pageshow', (event) => {
    if (event.persisted) window.location.reload();
});
