// ============================================================
// RND STAKING - DEPOSIT PAGE (v6, 30 Dec 2026 — deposit theft fix)
// ============================================================
// v6: STEP 1 "Start deposit" — the user enters the wallet he will send from
//     and the amount. The server saves this request (depositIntent).
//     STEP 2 wait 1 minute, send USDT. STEP 3 paste the TxHash → depositVerify.
//     A deposit is added automatically only if it came from that wallet with
//     that amount after the request. Anything else (no request, exchange
//     wallet, big amount …) is NOT lost: it goes to the admin review list
//     and is added after approval. "Under review" deposits are shown here.
// ------------------------------------------------------------
// v5 (8 Dec 2026): CLOUD FUNCTIONS
// - The deposit is now verified AND credited by the SERVER
//   (function depositVerify): BSC check, exact blockchain amount,
//   3 confirmations, one hash only once. The page cannot credit itself.
// - While confirmations are still coming, the page asks the server again
//   every 15 seconds (up to 10 minutes). A pending hash is remembered on
//   this device and checked again when the page is opened later.
// - Same design, same messages, same Recent Deposits list.
// - verifyTransaction.js and the ethers library are no longer needed here.
// ------------------------------------------------------------
// (v4 notes)
// Real BSC blockchain verification is UNCHANGED: it is done by
// verifyTransaction.js (completeDeposit / checkPendingVerifications /
// cleanupStaleLocks) with the same deposit address and USDT contract
// from wallet.js. That file will be reviewed in its own step.
//
// What changed vs. v3.1:
// - New design (same app shell as the dashboard), QR + copy address,
//   4-step guide, clear verification status.
// - Firebase cost: the page no longer downloads the whole user record,
//   and the live listener on the WHOLE transactions node is removed.
//   Recent deposits = one limited read (latest 60 transactions),
//   refreshed after a successful deposit. Only depositWallet is live.
// - Stale-lock cleanup runs only while the page is visible.
// - Banned users are stopped.
// - Explorer link (BscScan) for every recent deposit.
// - Works with verifyTransaction.js v4 (any amount, heartbeat locks,
//   atomic crediting). Pending checks are limited to this user's locks.
// ============================================================

import { initializeApp, getApps, getApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signOut } from "firebase/auth";
import { getDatabase, ref, get, onValue, query, orderByChild, limitToLast } from "firebase/database";
import { getFunctions, httpsCallable } from "firebase/functions";

// Wallet config (unchanged file)
import { WALLET_CONFIG } from './wallet.js';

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

// Reuse the default app if firebase.js (imported by verifyTransaction.js) created it
const app = getApps().some((a) => a.name === "[DEFAULT]") ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);
const fns = getFunctions(app, 'asia-southeast1');

const DEPOSIT_WALLET_ADDRESS = WALLET_CONFIG.DEPOSIT_WALLET;
const RECENT_SCAN = 60;
const RECENT_SHOW = 10;
const TIMEZONE = 'Asia/Kolkata';

// ============================================================
// STATE
// ============================================================
let staleCleanupInterval = null;
let balanceListenerOff = null;
let started = false;
let currentUid = null;

// ============================================================
// HELPERS
// ============================================================
const $ = (id) => document.getElementById(id);

function escapeHTML(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
const fmtUsd = (v) => '$' + num(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function formatDateTime(ts) {
    const n = num(ts);
    if (!n) return 'N/A';
    return new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: TIMEZONE }).format(new Date(n));
}

function showToast(message, type = 'success', duration = null) {
    const container = $('toastContainer');
    if (!container) return;
    const icons = {
        success: 'bi-check-circle-fill text-success',
        error: 'bi-x-octagon-fill text-danger',
        warning: 'bi-exclamation-triangle-fill text-warning',
        info: 'bi-info-circle-fill text-info'
    };
    const kind = icons[type] ? type : 'info';
    const toast = document.createElement('div');
    toast.className = `toast-custom ${kind}`;
    toast.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    const icon = document.createElement('i');
    icon.className = 'bi ' + icons[kind];
    const msg = document.createElement('span');
    msg.className = 'toast-msg';
    msg.textContent = String(message);
    toast.append(icon, msg);
    while (container.children.length >= 3) container.firstElementChild.remove();
    container.appendChild(toast);
    const showDuration = duration || (kind === 'error' ? 8000 : kind === 'warning' ? 7000 : 5000);
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateX(30px)';
        setTimeout(() => toast.remove(), 300);
    }, showDuration);
}

// ============================================================
// ERROR ANALYSIS (unchanged messages)
// ============================================================
function analyzeError(errorMsg, userAmount, blockchainAmountDirect) {
    const safeErrorMsg = escapeHTML(errorMsg || '');
    const msg = String(errorMsg || '').toLowerCase();

    // ========================================================
    // 0. ALREADY CREDITED
    // ========================================================

    if (
        msg.includes('already credited') ||
        msg.includes('already added') ||
        msg.includes('was already credited')
    ) {
        return {
            type: 'success',
            title: '✅ Already Credited',
            message: 'Yeh transaction pehle hi aapke account me add ho chuka hai.',
            statusHTML: `
                <i class="bi bi-check-circle-fill me-2"></i>
                ✅ <strong>Already Credited</strong>
                <br><small>Yeh transaction pehle hi aapke wallet me add ho chuka hai.</small>
                <br><small>💡 Dobara deposit karne ke liye naya transaction hash use karein.</small>
            `
        };
    }

    // ========================================================
    // 1. DUPLICATE TRANSACTION
    // ========================================================

    if (
        msg.includes('already been used') ||
        msg.includes('duplicate')
    ) {
        return {
            type: 'error',
            title: '🚫 Duplicate Transaction',
            message: 'This transaction hash has already been used. A TXID can only be used once.',
            statusHTML: `
                <i class="bi bi-x-octagon-fill me-2"></i>
                🚫 <strong>Duplicate Transaction</strong>
                <br><small>This transaction hash has already been deposited.</small>
                <br><small>💡 A TXID can only be used once. For a new deposit, use a new transaction hash.</small>
            `
        };
    }

    // ========================================================
    // 2. AMOUNT MISMATCH
    // ========================================================

    if (
        msg.includes('amount mismatch') ||
        msg.includes('shows') ||
        blockchainAmountDirect
    ) {
        let chainAmount = blockchainAmountDirect;

        if (!chainAmount) {
            const match =
                String(errorMsg).match(/shows\s*([\d.]+)/i) ||
                String(errorMsg).match(/blockchain\s*shows\s*([\d.]+)/i);

            if (match) {
                chainAmount = match[1];
            }
        }

        if (
            chainAmount !== undefined &&
            chainAmount !== null &&
            String(chainAmount).trim() !== '' &&
            Number.isFinite(Number(chainAmount)) &&
            Number(chainAmount) > 0
        ) {
            // Preserve the exact blockchain decimal amount.
            // Do not round the value to 6 decimal places.
            const formatted = String(chainAmount).trim();

            const displayAmount = formatted.includes('.')
                ? formatted.replace(/0+$/, '').replace(/\.$/, '')
                : formatted;

            return {
                type: 'warning',
                title: '💰 Amount Mismatch',
                message: `Aapne ${userAmount} USDT enter kiya, lekin blockchain pe ${displayAmount} USDT hai. Neeche button se sahi amount auto-fill karein.`,
                statusHTML: `
                    <i class="bi bi-exclamation-triangle-fill me-2"></i>
                    💰 <strong>Amount Mismatch</strong>
                    <br><small>Aapne enter kiya: <strong>${escapeHTML(userAmount)} USDT</strong></small>
                    <br><small>Blockchain pe actual: <strong>${escapeHTML(displayAmount)} USDT</strong></small>
                    <br><small>💡 Neeche button click karke sahi amount auto-fill karein, phir Verify dabayein.</small>
                    <br>
                    <button type="button" class="btn-refresh mt-2" id="autoFillBtn" data-amount="${escapeHTML(displayAmount)}" style="padding:8px 16px;font-size:0.8rem;">
                        <i class="bi bi-magic"></i>
                        Auto-fill ${escapeHTML(displayAmount)} USDT
                    </button>
                `,
                chainAmount: displayAmount
            };
        }

        return {
            type: 'warning',
            title: '💰 Amount Mismatch',
            message: 'Aapka amount blockchain se match nahi kar raha. Exact amount with decimals enter karein.',
            statusHTML: `
                <i class="bi bi-exclamation-triangle-fill me-2"></i>
                💰 <strong>Amount Mismatch</strong>
                <br><small>Aapne enter kiya: <strong>${escapeHTML(userAmount)} USDT</strong> but blockchain amount different hai.</small>
                <br><small>💡 Exact amount with decimals enter karein (e.g. 5.012)</small>
            `
        };
    }

    // ========================================================
    // 3. WRONG RECEIVER WALLET
    // ========================================================

    if (
        msg.includes('wrong receiver') ||
        msg.includes('wrong wallet')
    ) {
        return {
            type: 'error',
            title: '❌ Wrong Wallet',
            message: 'Yeh USDT hamare deposit address pe nahi bheja gaya. Sahi address pe bhejein.',
            statusHTML: `
                <i class="bi bi-x-octagon-fill me-2"></i>
                ❌ <strong>Wrong Receiver Wallet</strong>
                <br><small>Yeh transaction hamare deposit address pe nahi hui hai.</small>
                <br><small>💡 Ensure karein ki aapne <strong>sahi deposit address</strong> pe USDT (BEP20) bheja hai.</small>
            `
        };
    }

    // ========================================================
    // 4. INVALID TOKEN / WRONG CONTRACT
    // ========================================================

    if (
        msg.includes('invalid token') ||
        msg.includes('contract')
    ) {
        return {
            type: 'error',
            title: '❌ Wrong Token',
            message: 'Yeh USDT (BEP20) token nahi hai. Sahi contract se bhejein.',
            statusHTML: `
                <i class="bi bi-x-octagon-fill me-2"></i>
                ❌ <strong>Invalid Token Contract</strong>
                <br><small>Yeh transaction USDT (BEP20) ka nahi hai.</small>
                <br><small>💡 Sirf <strong>BSC Mainnet</strong> wala USDT hi deposit hota hai.</small>
            `
        };
    }

    // ========================================================
    // 5. NO USDT TRANSFER FOUND
    // ========================================================

    if (msg.includes('no usdt transfer')) {
        return {
            type: 'error',
            title: '❌ No USDT Transfer',
            message: 'Is transaction me USDT transfer nahi mila. Sahi TXID use karein.',
            statusHTML: `
                <i class="bi bi-x-octagon-fill me-2"></i>
                ❌ <strong>No USDT Transfer Found</strong>
                <br><small>Is transaction me koi USDT transfer event nahi hai.</small>
                <br><small>💡 Sirf <strong>USDT transfer</strong> wala TXID hi valid hai.</small>
            `
        };
    }

    // ========================================================
    // 6. TRANSACTION FAILED
    // ========================================================

    if (
        msg.includes('failed on blockchain') ||
        msg.includes('transaction failed')
    ) {
        return {
            type: 'error',
            title: '❌ Transaction Failed',
            message: 'Yeh transaction blockchain pe fail ho gaya. Doosra TXID try karein.',
            statusHTML: `
                <i class="bi bi-x-octagon-fill me-2"></i>
                ❌ <strong>Transaction Failed on Blockchain</strong>
                <br><small>Yeh transaction BSC pe fail ho chuka hai.</small>
                <br><small>💡 Failed transaction ka refund nahi hota. Sahi TXID use karein.</small>
            `
        };
    }

    // ========================================================
    // 7. TRANSACTION NOT FOUND
    // ========================================================

    if (
        msg.includes('not found') ||
        msg.includes('check the hash')
    ) {
        return {
            type: 'error',
            title: '🔍 Transaction Not Found',
            message: 'Yeh TXID blockchain pe nahi mila. Sahi hash use karein ya thodi der baad try karein.',
            statusHTML: `
                <i class="bi bi-x-octagon-fill me-2"></i>
                ❌ <strong>Transaction Not Found</strong>
                <br><small>Yeh TXID BSC blockchain pe nahi mila.</small>
                <br><small>💡 Check karein ki TXID sahi hai, ya 1-2 minute baad try karein.</small>
            `
        };
    }

    // ========================================================
    // 8. STILL PROCESSING
    // ========================================================

    if (
        msg.includes('already being processed') ||
        msg.includes('already being verified')
    ) {
        return {
            type: 'info',
            title: '⏳ Already Processing',
            message: 'Yeh transaction already verify ho raha hai. Please wait.',
            statusHTML: `
                <i class="bi bi-hourglass-split me-2"></i>
                ⏳ <strong>Already Processing</strong>
                <br><small>Yeh transaction abhi verify ho raha hai. Please wait karein.</small>
            `
        };
    }

    // ========================================================
    // 9. INSUFFICIENT CONFIRMATIONS / PENDING
    // ========================================================

    if (
        msg.includes('waiting for confirmations') ||
        msg.includes('confirmations')
    ) {
        return {
            type: 'info',
            title: '⏳ Waiting for Confirmations',
            message: 'Transaction mil gaya. Confirmations ka wait kar rahe hain...',
            statusHTML: `
                <i class="bi bi-hourglass-split me-2"></i>
                ⏳ <strong>Waiting for Confirmations</strong>
                <br><small>${safeErrorMsg}</small>
            `
        };
    }

    // ========================================================
    // 10. RPC / NETWORK ERROR
    // ========================================================

    if (
        msg.includes('rpc') ||
        msg.includes('network') ||
        msg.includes('timeout')
    ) {
        return {
            type: 'error',
            title: '🌐 Network Error',
            message: 'Blockchain se connect nahi ho pa rahe. Internet check karein aur try karein.',
            statusHTML: `
                <i class="bi bi-wifi-off me-2"></i>
                ❌ <strong>Network / RPC Error</strong>
                <br><small>Blockchain node se connect nahi ho pa raha.</small>
                <br><small>💡 Internet check karein, thodi der baad try karein.</small>
            `
        };
    }

    // ========================================================
    // 11. GENERIC FALLBACK
    // ========================================================

    return {
        type: 'error',
        title: '❌ Verification Failed',
        message: String(errorMsg || '') || 'Kuch problem aa gayi. Please try again.',
        statusHTML: `
            <i class="bi bi-x-octagon-fill me-2"></i>
            ❌ <strong>Verification Failed</strong>
            <br><small>${safeErrorMsg || 'Kuch problem aa gayi. Please dobara try karein.'}</small>
        `
    };
}


// ============================================================
// CLIPBOARD
// ============================================================
function copyToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text)
            .then(() => showToast('Address copied to clipboard!', 'success'))
            .catch(() => fallbackCopy(text));
    } else {
        fallbackCopy(text);
    }
}
function fallbackCopy(text) {
    const input = document.createElement('textarea');
    input.value = text;
    input.setAttribute('readonly', '');
    input.style.position = 'fixed';
    input.style.opacity = '0';
    document.body.appendChild(input);
    input.select();
    try { document.execCommand('copy'); showToast('Address copied to clipboard!', 'success'); }
    catch (_) { showToast('Failed to copy. Please copy manually.', 'error'); }
    input.remove();
}

// ============================================================
// APP SHELL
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
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSidebar(); });
window.addEventListener('resize', () => { if (window.innerWidth > 991) closeSidebar(); });
$('logoutBtnSidebar')?.addEventListener('click', async (e) => {
    e.preventDefault();
    cleanup();
    try { await signOut(auth); } catch (_) { /* ignore */ }
    window.location.replace('login.html');
});
onValue(ref(db, '.info/connected'), (snap) => {
    const el = $('liveIndicator');
    if (!el) return;
    const online = snap.val() === true;
    el.classList.toggle('offline', !online);
    const t = el.querySelector('.live-text');
    if (t) t.textContent = online ? 'Live' : 'Offline';
});

// ============================================================
// UI HELPERS
// ============================================================
function updateVerificationStatus(type, message) {
    const statusDiv = $('verificationStatus');
    if (!statusDiv) return;
    statusDiv.className = `verification-status show ${type}`;
    statusDiv.innerHTML = message;
}

function updateBalance(newBalance) {
    const text = fmtUsd(newBalance);
    const el = $('depositBalance');
    if (el) el.innerHTML = `${escapeHTML(text)}<small>USDT</small>`;
    const chip = $('rateChipValue');
    if (chip) chip.textContent = text;
}

// ============================================================
// RENDER
// ============================================================
function renderDepositUI(depositWallet) {
    const container = $('depositContent');
    if (!container) return;

    const depositAddress = DEPOSIT_WALLET_ADDRESS;
    const usdtContract = WALLET_CONFIG.USDT_CONTRACT || '';
    const minConfirmations = WALLET_CONFIG.MIN_CONFIRMATIONS || 3;
    const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=220x220&margin=0&data=${encodeURIComponent(depositAddress)}`;

    container.innerHTML = `
      <section class="dp-top">
        <div class="dp-balance">
          <div>
            <div class="lbl"><i class="bi bi-wallet2"></i>Deposit Wallet Balance</div>
            <div class="val" id="depositBalance">${escapeHTML(fmtUsd(depositWallet))}<small>USDT</small></div>
          </div>
          <div class="chips">
            <span class="dp-chip"><i class="bi bi-shield-check"></i>Blockchain verified</span>
            <span class="dp-chip"><i class="bi bi-diagram-3"></i>BNB Smart Chain (BEP20)</span>
            <span class="dp-chip"><i class="bi bi-check2-all"></i>${minConfirmations} confirmations</span>
          </div>
        </div>

        <div class="dp-address">
          <div class="qr-wrapper"><img src="${qrUrl}" alt="Deposit address QR code" id="qrCodeImg" width="130" height="130" loading="lazy"></div>
          <div>
            <h3><i class="bi bi-qr-code"></i>Send USDT (BEP20)</h3>
            <span class="net-badge"><i class="bi bi-exclamation-triangle"></i>Only USDT on BNB Smart Chain</span>
            <div class="wallet-address-box">
              <span class="address" id="depositAddress">${escapeHTML(depositAddress)}</span>
              <button class="copy-btn" id="copyAddressBtn" type="button"><i class="bi bi-copy"></i> Copy</button>
            </div>
            <div class="address-note">
              Sending any other token or network may lose your funds.<br>
              USDT contract: <span class="contract">${escapeHTML(usdtContract)}</span>
            </div>
          </div>
        </div>
      </section>

      <section class="section">
        <div class="section-head"><h2><i class="bi bi-signpost-split"></i>How to deposit (safe)</h2></div>
        <div class="dp-steps">
          <div class="dp-step"><b><span>1</span>Start deposit</b>Enter the wallet you will send from and the amount, then press <b style="display:inline;color:inherit">Start Deposit</b>. (First time per wallet only.)</div>
          <div class="dp-step"><b><span>2</span>Wait 1 minute</b>A 60-second timer runs. This protects your deposit from being claimed by anyone else.</div>
          <div class="dp-step"><b><span>3</span>Send USDT</b>Send exactly that amount of USDT (BEP20) from that wallet to the address above.</div>
          <div class="dp-step"><b><span>4</span>Verify</b>Paste the transaction hash (0x…) and press Verify.</div>
        </div>
      </section>

      <section class="section card-glass" id="intentSection">
        <div class="section-head"><h2><i class="bi bi-1-circle"></i>Start Deposit</h2></div>
        <div class="info-alert">
          <i class="bi bi-shield-lock"></i>
          <div>For your safety, tell us <strong>before sending</strong> which wallet you will send from and how much. Your deposit is then added automatically within a minute. <strong>Only needed the first time</strong> for a new wallet — after your first deposit, deposits from the same wallet are added automatically: just send and verify.</div>
        </div>
        <form id="intentForm" novalidate>
          <div class="verify-grid">
            <div>
              <label class="form-label" for="intentAmount">Amount you will send (USDT) <span class="required">*</span></label>
              <input type="number" id="intentAmount" class="form-control-custom" placeholder="e.g. 10" min="0.5" step="any" inputmode="decimal" autocomplete="off" required>
              <span class="form-hint">Send exactly this amount</span>
            </div>
            <div>
              <label class="form-label" for="intentFrom">Your sending wallet address (BEP20) <span class="required">*</span></label>
              <input type="text" id="intentFrom" class="form-control-custom mono" placeholder="0x... (the wallet you send FROM)" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="42" required>
              <span class="form-hint">Trust Wallet / MetaMask address you send from. Sending from an exchange? It will be checked by the admin.</span>
            </div>
            <div>
              <button type="submit" class="btn-primary-custom" id="intentBtn"><i class="bi bi-play-circle"></i><span>Start Deposit</span></button>
              <span class="form-hint">&nbsp;</span>
            </div>
          </div>
        </form>
        <div id="intentBox" class="intent-box" hidden></div>
      </section>

      <section class="section card-glass">
        <div class="section-head"><h2><i class="bi bi-2-circle"></i>Verify Deposit (Blockchain)</h2></div>
        <div class="info-alert">
          <i class="bi bi-info-circle"></i>
          <div>Your transaction is checked directly on the BSC blockchain. Minimum confirmations required: <strong>${minConfirmations}</strong>. Each TXID can be used only once.</div>
        </div>

        <form id="depositForm" novalidate>
          <div class="verify-grid">
            <div>
              <label class="form-label" for="depositAmount">Amount You Sent (USDT) <span class="required">*</span></label>
              <input type="number" id="depositAmount" class="form-control-custom" placeholder="e.g. 5.012" min="0.000001" step="any" inputmode="decimal" autocomplete="off" required>
              <span class="form-hint" id="depositAmountHint">Exact amount you sent (decimals OK)</span>
            </div>
            <div>
              <label class="form-label" for="txHash">Transaction Hash (TXID) <span class="required">*</span></label>
              <input type="text" id="txHash" class="form-control-custom" placeholder="0x..." autocomplete="off" autocapitalize="off" spellcheck="false" required>
              <span class="form-hint">66 characters, starts with 0x</span>
            </div>
            <div>
              <button type="submit" class="btn-primary-custom" id="verifyBtn"><i class="bi bi-check-circle"></i><span>Verify</span></button>
              <span class="form-hint">&nbsp;</span>
            </div>
          </div>
        </form>

        <div id="verificationStatus" class="verification-status" aria-live="polite"></div>
        <div id="pendingVerifications" class="mt-3"></div>
      </section>

      <section class="section card-glass" id="reviewSection" hidden>
        <div class="section-head"><h2><i class="bi bi-hourglass-split"></i>Under Admin Review</h2></div>
        <div id="reviewList"></div>
      </section>

      <section class="section card-glass">
        <div class="section-head"><h2><i class="bi bi-clock-history"></i>Recent Deposits</h2><a href="transactions.html">All transactions</a></div>
        <div id="recentDeposits"><div class="empty-state"><i class="bi bi-hourglass"></i>Loading deposits...</div></div>
      </section>
    `;

    $('copyAddressBtn')?.addEventListener('click', function () {
        copyToClipboard(depositAddress);
        this.classList.add('copied');
        this.innerHTML = '<i class="bi bi-check"></i> Copied!';
        setTimeout(() => {
            this.classList.remove('copied');
            this.innerHTML = '<i class="bi bi-copy"></i> Copy';
        }, 2000);
    });
    // Hide the QR box if the QR service is unreachable (address + copy still work)
    $('qrCodeImg')?.addEventListener('error', function () { this.closest('.qr-wrapper')?.setAttribute('hidden', ''); });
    updateBalance(depositWallet);
}

// ============================================================
// SERVER VERIFICATION (Cloud Function "depositVerify")
// Same callbacks as the old completeDeposit(): onPending / onSuccess / onError
// ============================================================
const POLL_MS = 15000;
const MAX_WAIT_MS = 10 * 60 * 1000;
const PENDING_TTL = 24 * 60 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pendingKey = (uid) => `rnd_dep_pending_${uid}`;
function readPending(uid) {
    try {
        const list = JSON.parse(localStorage.getItem(pendingKey(uid)) || '[]');
        return Array.isArray(list) ? list.filter((p) => p && /^0x[a-f0-9]{64}$/.test(p.txHash) && Date.now() - num(p.at) < PENDING_TTL) : [];
    } catch (_) { return []; }
}
function writePending(uid, list) { try { localStorage.setItem(pendingKey(uid), JSON.stringify(list.slice(-10))); } catch (_) { /* ignore */ } }
function addPending(uid, txHash, amount, intentId) { writePending(uid, readPending(uid).filter((p) => p.txHash !== txHash).concat([{ txHash, amount: num(amount), at: Date.now(), intentId: intentId || null }])); }

// ---- v6: deposit request (intent) ----
const LEAD_MS = 60 * 1000;
const INTENT_TTL = 6 * 60 * 60 * 1000;
const intentKey = (uid) => `rnd_dep_intent_${uid}`;
const fromKey = (uid) => `rnd_dep_from_${uid}`;
let intentTimer = null;
function readIntent(uid) {
    try {
        const it = JSON.parse(localStorage.getItem(intentKey(uid)) || 'null');
        return it && it.intentId && Date.now() - num(it.createdAt) < INTENT_TTL ? it : null;
    } catch (_) { return null; }
}
function writeIntent(uid, it) { try { if (it) localStorage.setItem(intentKey(uid), JSON.stringify(it)); else localStorage.removeItem(intentKey(uid)); } catch (_) { /* ignore */ } }
const shortAddr = (a) => a ? `${a.slice(0, 8)}…${a.slice(-6)}` : '';

function renderIntent(uid) {
    const box = $('intentBox');
    if (!box) return;
    if (intentTimer) { clearInterval(intentTimer); intentTimer = null; }
    const it = readIntent(uid);
    if (!it) { box.hidden = true; box.innerHTML = ''; return; }
    const paint = () => {
        const left = Math.max(0, LEAD_MS - (Date.now() - num(it.createdAt)));
        const ready = left <= 0;
        box.hidden = false;
        box.className = 'intent-box ' + (ready ? 'ready' : 'wait');
        box.innerHTML = `
          <div class="ib-head">
            <span class="ib-badge">${ready ? '<i class="bi bi-send-check"></i> Send now' : '<i class="bi bi-stopwatch"></i> Please wait'}</span>
            <button type="button" class="ib-cancel" id="intentCancel"><i class="bi bi-x-lg"></i> Cancel request</button>
          </div>
          <div class="ib-main">
            ${ready
                ? `<b>Now send exactly <span class="ib-amt">${escapeHTML(String(it.amount))} USDT</span> (BEP20)</b>`
                : `<b>Wait <span class="ib-amt" id="ibLeft">${Math.ceil(left / 1000)}s</span> before sending</b>`}
            <div class="ib-rows">
              <div><span>From your wallet</span><code>${escapeHTML(it.from)}</code></div>
              <div><span>To deposit address</span><code>${escapeHTML(DEPOSIT_WALLET_ADDRESS)}</code></div>
            </div>
            <small>${ready ? 'After sending, paste the transaction hash below and press Verify. This request is valid for 6 hours.' : 'Do not send yet. If you send before the timer ends, your deposit will be checked by the admin first.'}</small>
          </div>`;
        $('intentCancel')?.addEventListener('click', () => { writeIntent(uid, null); renderIntent(uid); syncVerifyAmount(uid); });
        if (ready && intentTimer) { clearInterval(intentTimer); intentTimer = null; }
    };
    paint();
    if (Date.now() - num(it.createdAt) < LEAD_MS) intentTimer = setInterval(paint, 1000);
    syncVerifyAmount(uid);
}
function syncVerifyAmount(uid) {
    const it = readIntent(uid);
    const inp = $('depositAmount'), hint = $('depositAmountHint');
    if (!inp) return;
    if (it) {
        if (!inp.value) inp.value = String(it.amount);
        if (hint) hint.textContent = `From your deposit request (${shortAddr(it.from)})`;
    } else if (hint) hint.textContent = 'Exact amount you sent (decimals OK)';
}

function attachIntentHandler(user) {
    const form = $('intentForm');
    if (!form || form.dataset.handlerAttached === 'true') return;
    form.dataset.handlerAttached = 'true';
    try { const f = localStorage.getItem(fromKey(user.uid)); if (f && $('intentFrom')) $('intentFrom').value = f; } catch (_) { /* ignore */ }
    $('intentFrom')?.addEventListener('input', function () { const c = this.value.replace(/\s+/g, ''); if (c !== this.value) this.value = c; });
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = $('intentBtn');
        if (btn.disabled) return;
        const amount = Number($('intentAmount').value);
        const from = String($('intentFrom').value || '').trim();
        if (!Number.isFinite(amount) || amount < 0.5) { showToast('Enter the amount you will send (minimum 0.5 USDT).', 'error'); $('intentAmount').focus(); return; }
        if (!/^0x[a-fA-F0-9]{40}$/.test(from)) { showToast('Enter your sending wallet address (0x + 40 characters).', 'error'); $('intentFrom').focus(); return; }
        if (from.toLowerCase() === DEPOSIT_WALLET_ADDRESS.toLowerCase()) { showToast('Enter YOUR wallet address, not the deposit address.', 'error'); return; }
        btn.disabled = true;
        const html = btn.innerHTML;
        btn.innerHTML = '<span class="spinner-border spinner-border-sm" role="status"></span> Saving...';
        try {
            const r = (await httpsCallable(fns, 'depositIntent', { timeout: 30000 })({ from, amount })).data || {};
            if (!r.ok) { showToast(r.error || 'Could not start the deposit. Please try again.', 'error', 7000); return; }
            writeIntent(user.uid, { intentId: r.intentId, from: r.from, amount: r.amount, createdAt: Date.now() - (LEAD_MS - num(r.waitMs)) });
            try { localStorage.setItem(fromKey(user.uid), r.from); } catch (_) { /* ignore */ }
            const inp = $('depositAmount'); if (inp) inp.value = String(r.amount);
            renderIntent(user.uid);
            showToast(r.waitMs > 0 ? 'Deposit request saved. Please wait 1 minute, then send.' : 'Deposit request ready. You can send now.', 'success', 6000);
            if (r.sharedWallet) showToast('This wallet is also used by another account, so the admin will check this deposit.', 'info', 8000);
        } catch (err) {
            console.error('depositIntent failed:', err);
            showToast('Network error. Please try again.', 'error');
        } finally {
            btn.disabled = false;
            btn.innerHTML = html;
        }
    });
    renderIntent(user.uid);
}

async function loadReviews(userId) {
    const sec = $('reviewSection'), list = $('reviewList');
    if (!sec || !list) return;
    try {
        const v = (await get(ref(db, `users/${userId}/depositReviewHashes`))).val() || {};
        const rows = Object.entries(v).filter(([h]) => /^0x[a-f0-9]{64}$/.test(h)).sort((a, b) => num(b[1] && b[1].at) - num(a[1] && a[1].at)).slice(0, 10);
        if (!rows.length) { sec.hidden = true; return; }
        list.innerHTML = rows.map(([h, x]) => `
          <div class="deposit-item">
            <div><div class="amount">${escapeHTML(num(x && x.amount).toFixed(4))} USDT</div><div class="date">${escapeHTML(formatDateTime(x && x.at))}</div></div>
            <div style="text-align:right"><span class="status-review"><i class="bi bi-hourglass-split"></i>Under review</span>
              <div class="badges"><span class="badge-mini badge-hash"><a href="https://bscscan.com/tx/${escapeHTML(h)}" target="_blank" rel="noopener">${escapeHTML(h.substring(0, 10) + '…' + h.slice(-6))}</a></span></div></div>
          </div>`).join('') + '<p class="form-hint" style="margin-top:8px">The admin checks these deposits and adds them to your Deposit Wallet after approval. You do not need to submit them again.</p>';
        sec.hidden = false;
    } catch (e) { console.warn('Reviews not loaded:', e); }
}
function removePending(uid, txHash) { writePending(uid, readPending(uid).filter((p) => p.txHash !== txHash)); }

async function realCompleteDeposit(userId, txHash, amount, onPending, onSuccess, onError, intentId) {
    const call = httpsCallable(fns, 'depositVerify', { timeout: 70000 });
    const startedAt = Date.now();
    const iid = intentId || (readIntent(userId) || {}).intentId || null;
    addPending(userId, txHash, amount, iid);
    while (true) {
        let r;
        try {
            r = (await call({ txHash, amount: num(amount), intentId: iid })).data || {};
        } catch (err) {
            console.error('depositVerify call failed:', err);
            if (Date.now() - startedAt < MAX_WAIT_MS && /unavailable|deadline|internal|network/i.test(String(err.code || err.message))) {
                await sleep(POLL_MS);
                continue;
            }
            return { success: false, error: 'Network error while verifying. Please try again in a minute.' };
        }
        if (r.ok && !r.alreadyCredited) {
            removePending(userId, txHash);
            if (onSuccess) onSuccess(r.newBalance, r.amountCredited, r.blockNumber);
            return { success: true, amount: r.amountCredited };
        }
        if (r.alreadyCredited) { removePending(userId, txHash); return { alreadyCredited: true }; }
        if (r.review) { removePending(userId, txHash); loadReviews(userId); return { review: true, amount: num(r.amount), message: r.error }; }
        if (r.pending || r.retryable) {
            if (r.pending && onPending) onPending(r.confirmations, null, 'pending');
            if (Date.now() - startedAt >= MAX_WAIT_MS) return { pending: true };
            await sleep(POLL_MS);
            continue;
        }
        removePending(userId, txHash);
        return { success: false, error: r.error || 'Verification failed', amountMismatch: !!r.amountMismatch, blockchainAmount: r.blockchainAmount || undefined };
    }
}

// ============================================================
// PENDING VERIFICATIONS (same flow as before)
// ============================================================
async function resumePendingVerifications(userId) {
    try {
        const pendingTxs = readPending(userId).map((p) => ({ txHash: p.txHash, lockData: { amount: p.amount }, intentId: p.intentId || null }));
        const container = $('pendingVerifications');
        if (!pendingTxs || pendingTxs.length === 0) {
            if (container) container.innerHTML = '';
            return;
        }
        const minConfirmations = WALLET_CONFIG.MIN_CONFIRMATIONS || 3;
        const pollingInterval = (WALLET_CONFIG.POLLING_INTERVAL || 15000) / 1000;

        if (container) {
            container.innerHTML = `
              <div class="pending-box">
                <i class="bi bi-arrow-repeat me-2"></i><strong>Resuming ${pendingTxs.length} pending verification(s)...</strong>
                ${pendingTxs.map((p) => `<div class="pending-row"><span class="polling-indicator"></span>${escapeHTML((p.txHash || '').substring(0, 20))}...<span class="badge-mini">Pending</span></div>`).join('')}
              </div>`;
        }

        await Promise.allSettled(pendingTxs.map((pending) =>
            realCompleteDeposit(
                userId,
                pending.txHash,
                (pending.lockData && pending.lockData.amount) || 0,
                (confirmations, currentBlock, blockNumber) => {
                    updateVerificationStatus('polling',
                        `<span class="polling-indicator"></span>Waiting for confirmations... (${num(confirmations)}/${minConfirmations})<br>
                         <small>Block: ${escapeHTML(blockNumber || 'pending')} | Auto-checking every ${pollingInterval} seconds...</small>`);
                },
                (newBalance, creditedAmount, blockNumber) => {
                    const finalAmount = (creditedAmount !== undefined && creditedAmount !== null)
                        ? Number(creditedAmount) : num(pending.lockData && pending.lockData.amount);
                    updateVerificationStatus('success',
                        `<i class="bi bi-check-circle-fill me-2"></i><strong>Pending Deposit Successfully Credited!</strong>
                         <br><small>Credited Amount: <strong>$${finalAmount.toFixed(6)} USDT</strong></small>
                         <br><small>New Balance: <strong>$${num(newBalance).toFixed(2)} USDT</strong></small>
                         <br><small>Verified on BSC Block: <strong>${escapeHTML(blockNumber || 'confirmed')}</strong></small>`);
                    showToast(`Pending deposit of $${finalAmount.toFixed(4)} USDT completed!`, 'success', 6000);
                    updateBalance(newBalance);
                    loadRecentDeposits(userId);
                    if (container) container.innerHTML = '';
                },
                (error) => {
                    const errMsg = (typeof error === 'object' && error !== null) ? (error.error || error.message || String(error)) : String(error);
                    const chainAmt = (typeof error === 'object' && error !== null) ? error.blockchainAmount : undefined;
                    const analysis = analyzeError(errMsg, (pending.lockData && pending.lockData.amount) || 0, chainAmt);
                    updateVerificationStatus(analysis.type === 'warning' ? 'error' : analysis.type, analysis.statusHTML);
                    showToast(analysis.message, analysis.type === 'warning' ? 'warning' : 'error', 8000);
                },
                pending.intentId
            ).then((res) => {
                if (res && res.review) {
                    updateVerificationStatus('info', `<i class="bi bi-hourglass-split me-2"></i><strong>Deposit under admin review</strong><br><small>${escapeHTML(res.message || '')}</small>`);
                    if (container) container.innerHTML = '';
                    return res;
                }
                if (res && !res.success && res.error) {
                    const analysis = analyzeError(res.error, (pending.lockData && pending.lockData.amount) || 0, res.blockchainAmount);
                    updateVerificationStatus(analysis.type === 'warning' ? 'error' : analysis.type, analysis.statusHTML);
                    if (container) container.innerHTML = '';
                } else if (res && res.alreadyCredited && container) container.innerHTML = '';
                return res;
            }).catch((err) => {
                console.error(`Resume pending error for ${pending.txHash}:`, err);
                return { success: false, error: err.message };
            })
        ));
    } catch (err) {
        console.error('Error in resumePendingVerifications:', err);
    }
}

// ============================================================
// RECENT DEPOSITS (one limited read, no listener)
// ============================================================
async function loadRecentDeposits(userId) {
    const container = $('recentDeposits');
    if (!container) return;
    try {
        const snap = await get(query(ref(db, `users/${userId}/transactions`), orderByChild('timestamp'), limitToLast(RECENT_SCAN)));
        const deposits = [];
        snap.forEach((c) => {
            const tx = c.val();
            if (tx && tx.type === 'deposit' && tx.status === 'success') deposits.push(tx);
        });
        deposits.sort((a, b) => num(b.timestamp) - num(a.timestamp));

        if (!deposits.length) {
            container.innerHTML = '<div class="empty-state"><i class="bi bi-inbox"></i>No recent deposits. Send USDT to your deposit address.</div>';
            return;
        }
        container.innerHTML = deposits.slice(0, RECENT_SHOW).map((tx) => {
            const hash = String(tx.txHash || '');
            const validHash = /^0x[a-fA-F0-9]{64}$/.test(hash);
            const shortHash = hash ? escapeHTML(hash.substring(0, 10) + '…' + hash.slice(-6)) : '';
            return `
              <div class="deposit-item">
                <div>
                  <div class="amount">+${escapeHTML(num(tx.amount).toFixed(4))} USDT</div>
                  <div class="date">${escapeHTML(formatDateTime(tx.timestamp))}</div>
                </div>
                <div style="text-align:right">
                  <span class="status-active"><i class="bi bi-check-circle-fill"></i>Verified</span>
                  <div class="badges">
                    ${tx.blockNumber ? `<span class="badge-mini">Block ${num(tx.blockNumber)}</span>` : ''}
                    ${tx.confirmations ? `<span class="badge-mini">${num(tx.confirmations)} conf.</span>` : ''}
                    ${shortHash ? `<span class="badge-mini badge-hash">${validHash ? `<a href="https://bscscan.com/tx/${escapeHTML(hash)}" target="_blank" rel="noopener">${shortHash}</a>` : shortHash}</span>` : ''}
                  </div>
                </div>
              </div>`;
        }).join('');
    } catch (error) {
        console.error('Error loading deposits:', error);
        container.innerHTML = '<div class="empty-state"><i class="bi bi-exclamation-triangle" style="color:var(--rnd-red)"></i>Could not load deposits. Please refresh.</div>';
    }
}

// ============================================================
// BALANCE LISTENER (tiny node)
// ============================================================
function listenToBalance(userId) {
    if (balanceListenerOff) { try { balanceListenerOff(); } catch (_) { /* ignore */ } balanceListenerOff = null; }
    balanceListenerOff = onValue(ref(db, `users/${userId}/depositWallet`), (snapshot) => {
        updateBalance(snapshot.exists() ? snapshot.val() : 0);
    });
}

// ============================================================
// AUTO-FILL (exact blockchain amount)
// ============================================================
document.addEventListener('click', (e) => {
    const btn = e.target.closest('#autoFillBtn');
    if (!btn) return;
    let amount = btn.dataset.amount;
    if (!amount) {
        const match = btn.textContent.match(/([\d.]+)/);
        if (match) amount = match[1];
    }
    if (!amount || !Number.isFinite(Number(amount)) || Number(amount) <= 0) {
        showToast('Could not auto-fill. Please enter the amount manually.', 'error');
        return;
    }
    const amountInput = $('depositAmount');
    if (amountInput) {
        amountInput.value = amount;
        amountInput.dispatchEvent(new Event('input', { bubbles: true }));
        showToast(`Auto-filled ${amount} USDT. Now press "Verify".`, 'success', 5000);
        btn.remove();
    }
});

// ============================================================
// DEPOSIT FORM SUBMIT (same verification flow)
// ============================================================
function attachFormHandler(user) {
    const form = $('depositForm');
    if (!form || form.dataset.handlerAttached === 'true') return;
    form.dataset.handlerAttached = 'true';

    // TXID: trim spaces while typing / pasting
    $('txHash')?.addEventListener('input', function () {
        const clean = this.value.replace(/\s+/g, '');
        if (clean !== this.value) this.value = clean;
    });

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const amountInput = $('depositAmount');
        const txHashInput = $('txHash');
        const verifyBtn = $('verifyBtn');

        if (verifyBtn.disabled) {
            showToast('Please wait, verification is already running...', 'info');
            return;
        }
        verifyBtn.disabled = true;

        const amount = Number(amountInput.value);
        const txHash = txHashInput.value.trim().toLowerCase();
        const minConfirmations = WALLET_CONFIG.MIN_CONFIRMATIONS || 3;
        const pollingInterval = (WALLET_CONFIG.POLLING_INTERVAL || 15000) / 1000;

        if (!Number.isFinite(amount) || amount <= 0) {
            showToast('Please enter a valid amount (more than 0).', 'error');
            amountInput.focus();
            verifyBtn.disabled = false;
            return;
        }
        if (!/^0x[a-f0-9]{64}$/.test(txHash)) {
            showToast('Please enter the complete 66-character BSC transaction hash.', 'error');
            txHashInput.focus();
            verifyBtn.disabled = false;
            return;
        }

        updateVerificationStatus('pending',
            `<i class="bi bi-hourglass-split me-2"></i><strong>Verifying on BSC blockchain...</strong>
             <span class="spinner-border spinner-border-sm ms-2" role="status"></span>
             <br><small>Please wait, this can take a little time...</small>`);

        const originalBtnHTML = verifyBtn.innerHTML;
        verifyBtn.innerHTML = '<span class="spinner-border spinner-border-sm" role="status"></span> Verifying...';
        let successFired = false;

        try {
            const result = await realCompleteDeposit(
                user.uid, txHash, amount,
                // ON PENDING
                (confirmations, currentBlock, blockNumber) => {
                    updateVerificationStatus('polling',
                        `<span class="polling-indicator"></span><strong>Waiting for confirmations...</strong> (${num(confirmations)}/${minConfirmations})
                         <br><small>Block: ${escapeHTML(blockNumber || 'pending')} | Auto-checking every ${pollingInterval} seconds</small>
                         <br><small>The transaction needs ${minConfirmations} confirmations.</small>`);
                    showToast(`Waiting for confirmations... (${num(confirmations)}/${minConfirmations})`, 'info', 3500);
                },
                // ON SUCCESS
                (newBalance, creditedAmount, blockNumber) => {
                    successFired = true;
                    const finalAmount = (creditedAmount !== undefined && creditedAmount !== null) ? Number(creditedAmount) : Number(amount);
                    updateVerificationStatus('success',
                        `<i class="bi bi-check-circle-fill me-2"></i><strong>Deposit Successfully Credited!</strong>
                         <br><small>Credited Amount: <strong>$${finalAmount.toFixed(6)} USDT</strong></small>
                         <br><small>New Balance: <strong>$${num(newBalance).toFixed(2)} USDT</strong></small>
                         <br><small>Verified on BSC Block: <strong>${escapeHTML(blockNumber || 'confirmed')}</strong></small>`);
                    showToast(`Deposit successful! $${finalAmount.toFixed(4)} USDT added to your Deposit Wallet.`, 'success', 6000);
                    writeIntent(user.uid, null);
                    renderIntent(user.uid);
                    updateBalance(newBalance);
                    amountInput.value = '';
                    txHashInput.value = '';
                    loadRecentDeposits(user.uid);
                },
                // ON ERROR
                (error) => {
                    if (successFired) return;
                    const errMsg = (typeof error === 'object' && error !== null) ? (error.error || error.message || String(error)) : String(error);
                    const chainAmt = (typeof error === 'object' && error !== null) ? error.blockchainAmount : undefined;
                    const analysis = analyzeError(errMsg, amount, chainAmt);
                    updateVerificationStatus(analysis.type === 'warning' ? 'error' : analysis.type, analysis.statusHTML);
                    showToast(analysis.message, analysis.type, 8000);
                }
            );

            if (!successFired && result) {
                if (result.amountMismatch) {
                    const analysis = analyzeError(result.error, amount, result.blockchainAmount);
                    updateVerificationStatus(analysis.type === 'warning' ? 'error' : analysis.type, analysis.statusHTML);
                    showToast(analysis.message, analysis.type, 8000);
                } else if (result.review) {
                    updateVerificationStatus('info',
                        `<i class="bi bi-hourglass-split me-2"></i><strong>Deposit found — under admin review</strong>
                         <br><small>${escapeHTML(result.message || 'It will be added to your Deposit Wallet after approval.')}</small>`);
                    showToast('Your deposit is being checked by the admin. It will be added after approval.', 'info', 8000);
                    amountInput.value = '';
                    txHashInput.value = '';
                } else if (result.alreadyCredited) {
                    updateVerificationStatus('success',
                        `<i class="bi bi-check-circle-fill me-2"></i><strong>Already Credited</strong>
                         <br><small>This transaction has already been added to your account.</small>`);
                    showToast('This deposit has already been credited.', 'success', 6000);
                } else if (result.pending) {
                    updateVerificationStatus('info',
                        `<i class="bi bi-hourglass-split me-2"></i><strong>Still waiting for confirmations</strong>
                         <br><small>Please try again in 1-2 minutes. Verification resumes automatically when you reopen this page.</small>`);
                } else if (result.error) {
                    const analysis = analyzeError(result.error, amount, result.blockchainAmount);
                    updateVerificationStatus(analysis.type === 'warning' ? 'error' : analysis.type, analysis.statusHTML);
                    showToast(analysis.message, analysis.type, 8000);
                }
            }
        } catch (error) {
            console.error('Deposit error:', error);
            if (!successFired) {
                const errMsg = (typeof error === 'object' && error !== null) ? (error.error || error.message || String(error)) : String(error);
                const analysis = analyzeError(errMsg, amount);
                updateVerificationStatus(analysis.type === 'warning' ? 'error' : analysis.type, analysis.statusHTML);
                showToast(analysis.message, analysis.type, 8000);
            }
        } finally {
            verifyBtn.disabled = false;
            verifyBtn.innerHTML = originalBtnHTML;
        }
    });
}

// ============================================================
// STALE LOCK CLEANUP (only while the page is visible)
// ============================================================
function startCleanupTimer() {
    // v5: locks live on the server now — nothing to clean in the browser
    stopCleanupTimer();
}
function stopCleanupTimer() {
    if (staleCleanupInterval) { clearInterval(staleCleanupInterval); staleCleanupInterval = null; }
}

function cleanup() {
    stopCleanupTimer();
    if (balanceListenerOff) { try { balanceListenerOff(); } catch (_) { /* ignore */ } balanceListenerOff = null; }
}
window.addEventListener('pagehide', cleanup);

// ============================================================
// MAIN
// ============================================================
onAuthStateChanged(auth, async (user) => {
    if (!user) {
        cleanup();
        window.location.replace('login.html');
        return;
    }
    if (started) return;
    started = true;
    currentUid = user.uid;

    try {

        // Small reads only (no full user download)
        const [banned, name, level1, depositWallet, uidField] = await Promise.all([
            get(ref(db, `users/${user.uid}/banned`)).then((s) => s.val()),
            get(ref(db, `users/${user.uid}/name`)).then((s) => s.val()),
            get(ref(db, `users/${user.uid}/teamStructure/level1`)).then((s) => s.val()),
            get(ref(db, `users/${user.uid}/depositWallet`)).then((s) => s.val()),
            get(ref(db, `users/${user.uid}/uid`)).then((s) => s.val())
        ]);

        if (banned === true || banned === 'true') {
            showToast('Your account has been banned. Please contact support.', 'error');
            cleanup();
            try { await signOut(auth); } catch (_) { /* ignore */ }
            setTimeout(() => window.location.replace('login.html'), 1500);
            return;
        }
        if (name === null && uidField === null && depositWallet === null) {
            // Record missing → dashboard knows how to set it up safely
            window.location.replace('dashboard.html');
            return;
        }

        const display = name || user.displayName || 'User';
        if ($('sidebarName')) $('sidebarName').textContent = display;
        if ($('sidebarUserId')) $('sidebarUserId').textContent = 'ID: ' + user.uid;
        if ($('sidebarAvatar')) $('sidebarAvatar').textContent = (String(display).trim().charAt(0) || 'U').toUpperCase();
        if ($('referralBadge')) $('referralBadge').textContent = String(num(level1));

        renderDepositUI(num(depositWallet));
        attachFormHandler(user);
        attachIntentHandler(user);
        loadReviews(user.uid);
        listenToBalance(user.uid);
        loadRecentDeposits(user.uid);
        resumePendingVerifications(user.uid);
    } catch (error) {
        console.error('Error loading deposit page:', error);
        started = false;
        const container = $('depositContent');
        if (container) {
            container.innerHTML = `
              <div class="state-box">
                <i class="bi bi-exclamation-triangle" style="color:var(--rnd-red)"></i>
                <h4>Error Loading Page</h4>
                <p>${escapeHTML(error.message || 'Please check your internet connection.')}</p>
                <button class="btn-primary-custom" type="button" onclick="location.reload()"><i class="bi bi-arrow-clockwise"></i>Refresh Page</button>
              </div>`;
        }
    }
});
