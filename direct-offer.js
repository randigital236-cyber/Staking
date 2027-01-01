// ============================================================
// DIRECT-OFFER.JS — v8 (Happy New Year Offer 2027, settings from Firebase)
// ------------------------------------------------------------
// v8 (1 Jan 2027) FIX: purchases of OLD direct members were missed.
//   The page found old direct members (joined before the directReferrals
//   list existed) with a search over all users, which Firebase Rules v41
//   no longer allow for members → they were silently skipped.
//   Now the server function offerMine counts ALL direct members (old and
//   new), their $50+ packages bought 1–10 Jan, and records them for the
//   admin page. If the server cannot be reached the old way is used.
// ------------------------------------------------------------
// v7 changes (vs v6) — same database paths, same Firebase Rules:
//   - "Minimum package" from Offer Settings (config.minPackage) is shown
//     clearly: packages below it do not count (e.g. New Year: $50+ only).
//   - Page refreshes the reward every 60 s while the offer is live, so a new
//     $50+ direct package shows up almost at once (Refresh button = instant).
//   - ONLY the Happy New Year 2027 offer is used. Its data is saved in its own
//     place: direct_offer/new_year_2027/... (Christmas 2026 data is never read
//     or shown). The general rule direct_offer/$offer covers it — no rule change.
//   - Before 1 Jan 2027 the page shows the countdown to the start.
//   - New Year look (fireworks, gold).
// ------------------------------------------------------------
// HOW TO RUN AN OFFER (owner) — NO code change, NO rules change:
//   Open "Direct Offer Admin" → Offer Settings. Set name, % reward,
//   start, end, withdrawal date, then "Show on website". Saved in Firebase:
//     direct_offer/active          = id of the offer shown (or empty)
//     direct_offer/list/{id}       = name (for past history)
//     direct_offer/{id}/config     = { name, title, percent, start, end,
//                                      withdrawFrom, withdrawOpen, minWithdraw }
//   No active offer → "Coming Soon" page + the user's past offer withdrawals.
//
// v6 changes (vs v5):
//   - Reward = config.percent (e.g. 10%) of EVERY package bought by the
//     user's DIRECT referrals between start and end. No minimum, no tiers.
//     Shown at once on this page (auto refresh every 2 min) and saved in
//     Firebase (direct_offer/{id}/purchases + user_claims) for the admin.
//   - Withdrawal opens automatically at withdrawFrom (e.g. 26 Dec 00:00).
//   - Referral commission is not touched — the offer reward is extra.
//   - Data paths are the same as before, under direct_offer/{id}/.
//   - The Firebase rule is GENERAL (direct_offer/$offer) and reads the same
//     config, so a new offer never needs a rule change.
//
// (v5 notes)
// v5 changes (vs v4):
//   [COST]   Rewards come from users/{uid}/directReferrals + each member's
//            packages node only. v4 live-listened to the FULL user node of
//            every referred user (all their transactions/history).
//            Old accounts without the list fall back to the v4 query once.
//   [FIX]    A paid / rejected withdrawal no longer blocks the next one when
//            the admin's old lock record was not updated.
//   [FIX]    Banned user cannot request; saved withdrawal address prefilled.
//   [SAFE]   Same database paths as v4, so direct-offer-admin.html keeps
//            working: <campaign>/purchases, user_claims, withdrawals,
//            user_withdrawals, rewards (lock), transactions,
//            users/{uid}/offer_transactions.
//   Rewards are calculated in the browser; the admin page checks every
//   request against the recorded purchases before paying (not tamper-proof
//   without a server — the admin check is the safety net).
// ============================================================
import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signOut } from "firebase/auth";
import { getDatabase, ref, get, update, runTransaction, query, orderByChild, equalTo, onValue } from "firebase/database";
import { getFunctions, httpsCallable } from "firebase/functions";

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
const offerMineFn = httpsCallable(getFunctions(app, "asia-southeast1"), "offerMine", { timeout: 60000 });

// ============================================================
// 🎯 OFFER — read from Firebase (set in Direct Offer Admin → Offer Settings)
// ============================================================
const OFFER_ROOT = "direct_offer";
// Built-in offer: shown when Firebase has no offer setting yet
// (admin page not opened yet / rules not published). Admin settings win.
const OFFER_ID = "new_year_2027";
const DEFAULT_OFFER = {
    id: OFFER_ID, name: "Happy New Year Offer 2027", title: "🎆 Happy New Year Offer",
    percent: 15, minPackage: 50, minWithdraw: 1,
    start: Date.parse("2027-01-01T00:00:00+05:30"),
    end: Date.parse("2027-01-10T23:59:59.999+05:30"),
    withdrawFrom: Date.parse("2027-01-11T00:00:00+05:30"),
    withdrawOpen: true,
    showUntil: Date.parse("2027-02-28T23:59:59+05:30")   // built-in offer page disappears after this
};

const DOMAIN = "https://staking.rndrandigital.com";
const AUTO_REFRESH_MS = 60 * 1000;          // while the offer is running
const FINAL_CACHE_MS = 30 * 60 * 1000;      // after it ended
const BATCH = 10;

const $ = (id) => document.getElementById(id);
let C = null;          // active offer config
let P = null;          // Firebase path of the offer: direct_offer/{id}
let START = 0, END = 0, WFROM = 0;

let uid = null;
let me = {};
let serverOffset = 0;
let earned = { total: 0, counts: {}, breakdown: {}, purchases: [] };
let rewardsReady = false;
let withdrawalsData = {};
let busy = false;
let loading = false;
let lastStatus = null;
let timers = [];
const unsubs = [];
let claimedIds = null;

// ============================================================
// Helpers
// ============================================================
const now = () => Date.now() + serverOffset;
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const fmt = (n) => num(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const isAddr = (a) => typeof a === "string" && /^0x[a-fA-F0-9]{40}$/.test(a.trim());
const genId = (p) => p + "_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
const dOpt = { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" };
const fDate = (t) => t ? new Date(t).toLocaleDateString("en-IN", dOpt) : "—";
const fDateTime = (t) => t ? new Date(t).toLocaleString("en-IN", { ...dOpt, hour: "2-digit", minute: "2-digit" }) : "—";

function toMillis(v) {
    if (v == null || v === "") return NaN;
    if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
    if (typeof v === "object" && typeof v.seconds === "number") return v.seconds * 1000;
    const n = Number(v);
    if (!isNaN(n)) return n < 1e12 ? n * 1000 : n;
    return Date.parse(v);
}

function showToast(message, type = "success") {
    const c = $("toastContainer");
    if (!c) return;
    const t = document.createElement("div");
    t.className = `toast-custom ${type === "success" ? "success" : "error"}`;
    const i = document.createElement("i");
    i.className = "bi " + (type === "success" ? "bi-check-circle-fill text-success" : "bi-exclamation-triangle-fill text-danger");
    const s = document.createElement("span");
    s.className = "toast-msg";
    s.textContent = message;
    t.append(i, s);
    while (c.children.length >= 3) c.firstElementChild.remove();
    c.appendChild(t);
    setTimeout(() => { t.style.opacity = "0"; setTimeout(() => t.remove(), 300); }, 5000);
}

async function copyText(text, label) {
    try { await navigator.clipboard.writeText(text); showToast(`${label} copied!`); }
    catch { showToast("Copy failed. Please copy manually.", "error"); }
}

const PCT_KEY = "pct";
function tierFor(amount) {
    const a = num(amount);
    if (!C || a <= 0 || a < num(C.minPackage)) return null;
    return { key: PCT_KEY, reward: round2(a * C.percent / 100), label: `${C.percent}% of package` };
}

function withdrawOpenNow() {
    return !!(C && C.withdrawOpen !== false && now() >= WFROM);
}

// Active offer from Firebase → null when none / not set up
function builtInOffer() {
    return now() <= DEFAULT_OFFER.showUntil ? { ...DEFAULT_OFFER } : null;
}
function parseCfg(id, cfg) {
    if (!cfg || !(num(cfg.percent) > 0) || !(num(cfg.start) > 0) || !(num(cfg.end) > num(cfg.start))) return null;
    return {
        id, name: String(cfg.name || "Direct Offer"), title: String(cfg.title || cfg.name || "Direct Offer"),
        percent: num(cfg.percent), minPackage: num(cfg.minPackage), minWithdraw: num(cfg.minWithdraw) || 1,
        start: num(cfg.start), end: num(cfg.end), withdrawFrom: num(cfg.withdrawFrom) || num(cfg.end) + 1,
        withdrawOpen: cfg.withdrawOpen !== false
    };
}
async function loadOfferById(id) {
    let cfg = null;
    try { cfg = (await get(ref(db, `${OFFER_ROOT}/${id}/config`))).val(); } catch (_) { cfg = null; }
    return parseCfg(id, cfg);
}
// Only the New Year offer. Admin "Show on website" off → active = "none" → Coming Soon.
async function loadActiveOffer() {
    let id = null;
    try { id = (await get(ref(db, `${OFFER_ROOT}/active`))).val(); } catch (_) { id = null; }
    if (id === "none") return null;
    const o = await loadOfferById(OFFER_ID).catch(() => null);
    return o || builtInOffer();
}

const isNewYear = (o) => !!o && /new\s*year/i.test(`${o.name} ${o.title} ${o.id}`);

function fireworksHtml() {
    return `<div class="ny-sky" aria-hidden="true">${[1, 2, 3, 4, 5, 6].map((i) => `<i class="fw fw${i}"></i>`).join("")}${Array.from({ length: 18 }, (_, i) => `<b class="cf cf${i % 6}" style="left:${(i * 53) % 100}%;animation-delay:${(i * 0.37).toFixed(2)}s"></b>`).join("")}</div>`;
}

function campaignStatus() {
    const t = now();
    if (t < START) return "UPCOMING";
    if (t <= END) return "ACTIVE";
    return "ENDED";
}

function initServerTime() {
    return new Promise((resolve) => {
        let done = false;
        const t = setTimeout(() => { if (!done) { done = true; resolve(); } }, 3000);
        unsubs.push(onValue(ref(db, ".info/serverTimeOffset"), (snap) => {
            serverOffset = Number(snap.val() || 0);
            if (!done) { done = true; clearTimeout(t); resolve(); }
        }));
    });
}

// ============================================================
// Profile (small fields only)
// ============================================================
async function loadMe() {
    const f = ["name", "username", "email", "referralCode", "banned", "teamStructure", "totalReferrals"];
    const snaps = await Promise.all([...f.map((k) => get(ref(db, `users/${uid}/${k}`))), get(ref(db, `users/${uid}/withdrawalSettings/savedAddress`)).catch(() => null)]);
    f.forEach((k, i) => { me[k] = snaps[i].val(); });
    me.savedAddress = snaps[f.length] && snaps[f.length].exists() ? String(snaps[f.length].val() || "") : "";
    me.refCode = me.referralCode || uid.substring(0, 8);
    me.isBanned = me.banned === true || me.banned === "true";
    const name = me.name || me.username || "User";
    if ($("sidebarName")) $("sidebarName").textContent = name;
    if ($("sidebarUserId")) $("sidebarUserId").textContent = "ID: " + uid;
    if ($("sidebarAvatar")) $("sidebarAvatar").textContent = (String(name).trim().charAt(0) || "U").toUpperCase();
    if ($("referralBadge")) $("referralBadge").textContent = num((me.teamStructure || {}).level1) || num(me.totalReferrals);
}

// ============================================================
// Rewards — direct referrals' packages bought inside the offer dates
// ============================================================
async function loadMembers() {
    // { memberUid: { name, packages|null } }
    const out = {};
    const listSnap = await get(ref(db, `users/${uid}/directReferrals`));
    const list = listSnap.val() || {};
    Object.entries(list).forEach(([k, v]) => {
        const m = (v && typeof v === "object" && v.uid) ? String(v.uid) : k;
        if (m && m !== uid) out[m] = { name: (v && v.name) || "", packages: null };
    });

    const expected = num((me.teamStructure || {}).level1);
    if (Object.keys(out).length < expected) {
        // Old accounts: list incomplete → one-time query by referredBy (v4 method)
        const vals = [...new Set([me.refCode, uid].filter(Boolean))];
        const snaps = await Promise.all(vals.map((v) => get(query(ref(db, "users"), orderByChild("referredBy"), equalTo(v))).catch(() => null)));
        snaps.forEach((s) => s && s.forEach((c) => {
            if (c.key === uid) return;
            const v = c.val() || {};
            out[c.key] = { name: v.name || v.username || (out[c.key] && out[c.key].name) || "", packages: v.packages || {} };
        }));
    }

    const need = Object.keys(out).filter((m) => out[m].packages === null);
    for (let i = 0; i < need.length; i += BATCH) {
        const part = need.slice(i, i + BATCH);
        const snaps = await Promise.all(part.map((m) => get(ref(db, `users/${m}/packages`)).catch(() => null)));
        part.forEach((m, j) => { out[m].packages = (snaps[j] && snaps[j].val()) || {}; });
    }
    return out;
}

function compute(members) {
    const counts = { [PCT_KEY]: 0 }, breakdown = { [PCT_KEY]: 0 };
    const purchases = [];
    let total = 0, business = 0;
    for (const [buyerUid, m] of Object.entries(members)) {
        for (const [pkgId, pkg] of Object.entries(m.packages || {})) {
            if (!pkg || (pkg.status !== "active" && pkg.status !== "completed") || pkg.refunded === true) continue;
            const amt = num(pkg.usdtAmount ?? pkg.totalAmount);
            const tier = tierFor(amt);
            if (!tier) continue;
            const t = toMillis(pkg.purchaseDate || pkg.timestamp || pkg.createdAt);
            if (isNaN(t) || t < START || t > END) continue;
            counts[tier.key]++;
            business += amt;
            breakdown[tier.key] += tier.reward;
            total += tier.reward;
            purchases.push({ purchaseId: `${buyerUid}_${pkgId}`, buyerUid, buyerName: m.name, amt, tier, time: t });
        }
    }
    purchases.sort((a, b) => b.time - a.time);
    return { total: round2(total), business: round2(business), counts, breakdown, purchases };
}

// Audit records for the admin page (same paths as v4, written once per purchase)
async function writeAudit(purchases) {
    try {
        if (claimedIds === null) {
            const s = await get(ref(db, `${P}/user_claims/${uid}`));
            claimedIds = new Set(Object.keys(s.val() || {}));
        }
        const updates = {};
        const fresh = [];
        for (const p of purchases) {
            if (claimedIds.has(p.purchaseId)) continue;
            updates[`purchases/${p.purchaseId}`] = {
                purchaseId: p.purchaseId, buyerUid: p.buyerUid, directReferrerUid: uid,
                packageAmount: p.amt, tierKey: p.tier.key, rewardAmount: p.tier.reward,
                status: "completed", timestamp: p.time, campaignId: P
            };
            updates[`user_claims/${uid}/${p.purchaseId}`] = {
                purchaseId: p.purchaseId, amount: p.amt, tierKey: p.tier.key, reward: p.tier.reward, claimedAt: Date.now()
            };
            fresh.push(p.purchaseId);
        }
        if (fresh.length) { await update(ref(db, P), updates); fresh.forEach((id) => claimedIds.add(id)); }
    } catch (e) { console.warn("Audit write skipped:", e.message); }
}

const cacheKey = () => `offer_sync_v6_${P}_${uid}`;
function readCache() {
    try { const c = JSON.parse(localStorage.getItem(cacheKey()) || "null"); return c && c.earned && typeof c.time === "number" ? c : null; } catch { return null; }
}
function writeCache() {
    try { localStorage.setItem(cacheKey(), JSON.stringify({ time: Date.now(), earned })); } catch { /* ignore */ }
}

async function refreshRewards(force = false) {
    if (loading) return;
    const status = campaignStatus();
    if (status === "UPCOMING") { rewardsReady = true; renderOffer(); return; }
    if (status === "ENDED" && !force) {
        const c = readCache();
        if (c && Date.now() - c.time < FINAL_CACHE_MS) { earned = c.earned; rewardsReady = true; renderOffer(); return; }
    }
    loading = true;
    setRefreshing(true);
    try {
        let fromServer = null;
        try { fromServer = (await offerMineFn({})).data || null; } catch (se) { console.warn("offerMine not available, using page count:", se && se.code); }
        if (fromServer && fromServer.ok && fromServer.active) {
            const list = (fromServer.purchases || []).map((p) => ({
                purchaseId: p.purchaseId, buyerUid: p.buyerUid, buyerName: p.buyerName, amt: num(p.amt), time: num(p.time),
                tier: { key: PCT_KEY, reward: num(p.reward), label: `${C.percent}% of package` }
            }));
            earned = { total: round2(fromServer.total), business: round2(fromServer.business), counts: { [PCT_KEY]: list.length }, breakdown: { [PCT_KEY]: round2(fromServer.total) }, purchases: list };
        } else {
            const members = await loadMembers();
            earned = compute(members);
            writeAudit(earned.purchases);
        }
        rewardsReady = true;
        if (campaignStatus() === "ENDED") writeCache();
        renderOffer();
    } catch (e) {
        console.error("Rewards load error:", e);
        showToast("Could not load your offer rewards. Tap Refresh.", "error");
    } finally {
        loading = false;
        setRefreshing(false);
    }
}

function setRefreshing(on) {
    const b = $("offerRefreshBtn");
    if (!b) return;
    b.disabled = on;
    b.innerHTML = on ? '<span class="spinner-border spinner-border-sm"></span> Updating' : '<i class="bi bi-arrow-clockwise"></i> Refresh';
}

// ============================================================
// Withdrawals
// ============================================================
function balances() {
    let paid = 0, pending = 0, latest = null, open = null;
    for (const [id, w] of Object.entries(withdrawalsData)) {
        if (!w) continue;
        const s = String(w.status || "pending").toLowerCase();
        const a = num(w.amount);
        if (s === "paid") paid += a;
        else if (s === "pending" || s === "approved") { pending += a; open = open || { id, ...w }; }
        if (!latest || num(w.requestedAt) > num(latest.requestedAt)) latest = { id, ...w };
    }
    return { paid: round2(paid), pending: round2(pending), withdrawable: Math.max(0, round2(earned.total - paid - pending)), latest, open };
}

function listenWithdrawals() {
    unsubs.push(onValue(ref(db, `${P}/user_withdrawals/${uid}`), (snap) => {
        withdrawalsData = snap.val() || {};
        renderOffer();
    }, (err) => console.error("Withdrawal listener error:", err)));
}

function openConfirm() {
    if (me.isBanned) return showToast("Your account is blocked. Please contact support.", "error");
    if (campaignStatus() !== "ENDED") return showToast("Withdrawals open after the offer ends.", "error");
    if (!withdrawOpenNow()) return showToast(`Offer withdrawals open on ${fDateTime(WFROM)}.`, "error");
    if (!rewardsReady) return showToast("Calculating your rewards, please wait.", "error");
    const b = balances();
    if (b.open) return showToast("You already have a request in progress.", "error");
    const addr = $("offerAddress").value.trim();
    const amt = round2(parseFloat($("offerAmount").value || 0));
    const min = num(C.minWithdraw) || 1;
    if (!amt || amt < min) return showToast(`Minimum withdrawal is $${min}.`, "error");
    if (amt > b.withdrawable + 1e-9) return showToast("Amount is more than your available reward.", "error");
    if (!isAddr(addr)) return showToast("Enter a valid BEP-20 address (0x + 40 characters).", "error");
    $("cfAmount").textContent = `$${fmt(amt)} USDT`;
    $("cfAddress").textContent = addr;
    $("offerConfirm").classList.add("active");
}

async function submitWithdrawal() {
    if (busy) return;
    busy = true;
    const btn = $("cfSubmit");
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> Submitting...';
    const lockRef = ref(db, `${P}/rewards/${uid}`);
    try {
        const addr = $("offerAddress").value.trim();
        const amt = round2(parseFloat($("offerAmount").value || 0));
        const b = balances();
        if (campaignStatus() !== "ENDED" || !withdrawOpenNow() || !isAddr(addr) || !amt || amt > b.withdrawable + 1e-9 || b.open) {
            showToast("Request not allowed. Please refresh and try again.", "error");
            return;
        }
        const withdrawalId = genId("dw");
        const txId = genId("tx");
        const ts = now();

        const lock = await runTransaction(lockRef, (cur) => {
            if (cur && (cur.status === "pending" || cur.status === "approved")) {
                // Block only if that request is really still open
                const w = cur.withdrawalId ? withdrawalsData[cur.withdrawalId] : null;
                const ws = w ? String(w.status || "pending").toLowerCase() : null;
                const stillOpen = w && (ws === "pending" || ws === "approved");
                if (stillOpen) return;
            }
            return { ...(cur || {}), status: "pending", walletAddress: addr, withdrawalId, transactionId: txId, requestedAmount: amt, requestedAt: ts, updatedAt: ts };
        });
        if (!lock.committed) { showToast("A withdrawal is already in progress.", "error"); return; }

        const date = new Date(ts).toISOString().split("T")[0];
        const userTx = {
            type: "direct_offer_withdrawal", subtype: `${C.name} Withdrawal`, amount: amt, currency: "USDT",
            network: "BEP-20 / BNB Smart Chain", status: "pending", walletAddress: addr, withdrawalId, timestamp: ts, date,
            description: `${C.name} Withdrawal of $${amt} USDT (BEP-20)`, txId, txHash: null
        };
        try {
            await update(ref(db), {
                [`${P}/withdrawals/${withdrawalId}`]: {
                    campaignName: C.name, campaignId: P, type: "direct_offer_withdrawal", asset: "USDT", network: "BEP-20 / BNB Smart Chain",
                    amount: amt, status: "pending", userId: uid, username: me.username || me.name || uid, email: me.email || null,
                    referralCode: me.refCode || null, walletAddress: addr, requestedAt: ts, withdrawalId, transactionId: txId,
                    earnedAtRequest: earned.total, paidBeforeRequest: b.paid
                },
                [`${P}/user_withdrawals/${uid}/${withdrawalId}`]: {
                    withdrawalId, transactionId: txId, amount: amt, status: "pending", walletAddress: addr, requestedAt: ts, paidAt: null, txHash: null, rejectReason: null
                },
                [`users/${uid}/offer_transactions/${txId}`]: userTx,
                [`${P}/transactions/${txId}`]: { ...userTx, userId: uid }
            });
        } catch (writeErr) {
            await update(lockRef, { status: "failed", updatedAt: Date.now() }).catch(() => {});
            throw writeErr;
        }
        $("offerConfirm").classList.remove("active");
        $("offerAmount").value = "";
        showToast("Withdrawal request submitted. Awaiting admin approval.");
    } catch (err) {
        console.error(err);
        showToast("Withdrawal failed. Please try again.", "error");
    } finally {
        busy = false;
        btn.disabled = false;
        btn.innerHTML = '<i class="bi bi-check-circle"></i> Confirm';
    }
}

// ============================================================
// Render — offer page
// ============================================================
function buildOfferShell() {
    const link = `${DOMAIN}/register.html?ref=${encodeURIComponent(me.refCode)}`;
    const ny = isNewYear(C);
    const minTxt = C.minPackage > 0 ? `$${fmt(C.minPackage).replace(/\.00$/, "")}` : "";
    $("offerRoot").classList.toggle("ny", ny);
    $("offerRoot").innerHTML = `
    <section class="of-hero card-glass">
        ${ny ? fireworksHtml() : ""}
        <div class="of-hero-main">
            <span class="of-status" id="ofStatus"></span>
            ${ny ? `<div class="ny-year"><span>Happy New Year</span><b>${new Date(END).getFullYear()}</b></div>` : ""}
            <h2>${esc(C.name)}</h2>
            <p class="text-muted">Get <b>${C.percent}% extra instantly</b> on every package${minTxt ? ` of <b>${minTxt} or more</b>` : ""} that your <b>direct referrals</b> buy between <b>${esc(fDate(START))}</b> and <b>${esc(fDate(END))}</b> (India time). ${minTxt ? `Packages below ${minTxt} do not count.` : "Every package counts — no minimum."} Your normal referral commission stays the same. Withdrawal opens on <b>${esc(fDate(WFROM))}</b>.</p>
            ${minTxt ? `<div class="ny-chips"><span><i class="bi bi-check2-circle"></i> ${minTxt}+ package</span><span><i class="bi bi-lightning-charge"></i> ${C.percent}% shown at once</span><span><i class="bi bi-person-check"></i> Direct referrals</span></div>` : ""}
            <div class="of-count" id="ofCount" aria-live="polite">
                <div><b id="cdD">00</b><span>Days</span></div><div><b id="cdH">00</b><span>Hours</span></div>
                <div><b id="cdM">00</b><span>Min</span></div><div><b id="cdS">00</b><span>Sec</span></div>
            </div>
            <div class="of-count-label" id="ofCountLabel"></div>
        </div>
        <div class="of-reward">
            <span>Your offer reward</span>
            <strong id="ofEarned">$0.00</strong>
            <small id="ofEarnedNote">Calculating...</small>
            <button type="button" class="btn-outline-custom" id="offerRefreshBtn"><i class="bi bi-arrow-clockwise"></i> Refresh</button>
        </div>
    </section>

    <section class="of-stats">
        <div class="of-stat"><span>Eligible purchases</span><b id="stIds">0</b></div>
        <div class="of-stat"><span>Paid to you</span><b id="stPaid">$0.00</b></div>
        <div class="of-stat"><span>In process</span><b id="stPending">$0.00</b></div>
        <div class="of-stat"><span>Available</span><b id="stAvail">$0.00</b></div>
    </section>

    <section class="of-grid">
        <div class="of-col">
            <div class="card-glass">
                <div class="section-head"><h2><i class="bi bi-gift"></i>${C.percent}% on every direct package${minTxt ? ` of ${minTxt}+` : ""}</h2></div>
                <div class="of-tiers">
                    <div class="of-tier head"><span>Direct referral buys</span><span>You get</span><span></span></div>
                    ${[...new Set([Math.round(num(C.minPackage)) || 10, 100, 250, 500, 1000, 1500, 2000].filter((x) => x >= num(C.minPackage)))].sort((x, y) => x - y).map((a) => `<div class="of-tier"><span>$${a.toLocaleString("en-US")} package</span><b>$${fmt(a * C.percent / 100)}</b><span></span></div>`).join("")}
                    <div class="of-tier"><span>Any bigger package</span><b>${C.percent}% of the amount</b><span></span></div>
                    ${minTxt ? `<div class="of-tier no"><span>Below ${minTxt}</span><b>Not eligible</b><span></span></div>` : ""}
                    <div class="of-tier"><span><b>Your direct business in the offer</b></span><b id="ofBusiness">$0.00</b><span id="ofBusinessNote"></span></div>
                </div>
            </div>
            <div class="card-glass">
                <div class="section-head"><h2><i class="bi bi-link-45deg"></i>Your referral link</h2></div>
                <div class="of-link"><code>${esc(link)}</code><button type="button" class="copy-btn" id="ofCopyLink"><i class="bi bi-clipboard"></i> Copy</button></div>
                <p class="form-hint">Only <b>direct</b> referrals count${minTxt ? `, packages of ${minTxt} or more` : ""}. Refunded or cancelled packages do not count.</p>
            </div>
            <div class="card-glass">
                <div class="section-head"><h2><i class="bi bi-list-check"></i>Eligible purchases</h2></div>
                <div id="ofPurchases"></div>
            </div>
        </div>

        <div class="of-col">
            <div class="card-glass">
                <div class="section-head"><h2><i class="bi bi-cash-coin"></i>Withdraw reward</h2></div>
                <div class="of-info" id="ofInfo"></div>
                <div id="ofForm" hidden>
                    <label class="form-label" for="offerAmount">Amount (USDT)</label>
                    <div class="amount-wrap">
                        <input type="number" id="offerAmount" class="form-control-custom" step="0.01" min="${num(C.minWithdraw) || 1}" inputmode="decimal" placeholder="0.00">
                        <button type="button" class="max-btn" id="offerMax">MAX</button>
                    </div>
                    <label class="form-label" for="offerAddress" style="margin-top:14px">BEP-20 wallet address</label>
                    <input type="text" id="offerAddress" class="form-control-custom mono" placeholder="0x..." autocomplete="off" spellcheck="false" maxlength="42">
                    <span class="form-hint">USDT on BNB Smart Chain (BEP-20). Check the address carefully.</span>
                    <button type="button" class="btn-primary-custom of-btn" id="offerWithdrawBtn"><i class="bi bi-arrow-up-right"></i> Request Withdrawal</button>
                </div>
            </div>
            <div class="card-glass">
                <div class="section-head"><h2><i class="bi bi-clock-history"></i>My offer withdrawals</h2></div>
                <div id="ofHistory"></div>
            </div>
        </div>
    </section>`;


    $("offerRefreshBtn").addEventListener("click", () => refreshRewards(true));
    $("ofCopyLink").addEventListener("click", () => copyText(link, "Referral link"));
    $("offerWithdrawBtn").addEventListener("click", openConfirm);
    $("offerMax").addEventListener("click", () => { $("offerAmount").value = balances().withdrawable.toFixed(2); });
    if (me.savedAddress && isAddr(me.savedAddress)) $("offerAddress").value = me.savedAddress;
}

function historyHtml(list) {
    if (!list.length) return '<div class="empty"><i class="bi bi-inbox"></i>No withdrawals yet</div>';
    return list.map((w) => {
        const s = String(w.status || "pending").toLowerCase();
        const tx = w.txHash ? `<a href="https://bscscan.com/tx/${encodeURIComponent(w.txHash)}" target="_blank" rel="noopener noreferrer">View payment</a>` : "";
        const reason = s === "rejected" && w.rejectReason ? `<div class="h-reason">Reason: ${esc(w.rejectReason)}</div>` : "";
        return `<div class="h-item">
            <div class="h-main"><b>$${fmt(w.amount)} USDT</b>${w.campaignName ? `<small>${esc(w.campaignName)}</small>` : ""}<div class="h-date">${esc(fDateTime(num(w.requestedAt)))}</div>${reason}</div>
            <div class="h-side"><span class="h-st ${esc(s)}">${esc(s)}</span>${tx}</div>
        </div>`;
    }).join("");
}

function renderOffer() {
    if (!C || !$("ofEarned")) return;
    const status = campaignStatus();
    const b = balances();
    const ids = Object.values(earned.counts || {}).reduce((a, x) => a + num(x), 0);

    const badge = { UPCOMING: ["upcoming", "Starts soon"], ACTIVE: ["active", "Offer live"], ENDED: ["ended", "Offer ended"] }[status];
    $("ofStatus").className = "of-status " + badge[0];
    $("ofStatus").textContent = badge[1];
    $("ofEarned").textContent = rewardsReady ? `$${fmt(earned.total)}` : "…";
    $("ofEarnedNote").textContent = rewardsReady ? `${ids} eligible purchase${ids === 1 ? "" : "s"}` : "Calculating...";
    $("stIds").textContent = ids;
    $("stPaid").textContent = `$${fmt(b.paid)}`;
    $("stPending").textContent = `$${fmt(b.pending)}`;
    $("stAvail").textContent = `$${fmt(b.withdrawable)}`;
    $("ofBusiness").textContent = rewardsReady ? `$${fmt(earned.business)}` : "…";
    $("ofBusinessNote").textContent = rewardsReady ? `= $${fmt(earned.total)} reward` : "";

    $("ofPurchases").innerHTML = earned.purchases && earned.purchases.length
        ? earned.purchases.map((p) => `<div class="p-item"><div><b>${esc(p.buyerName || p.buyerUid.slice(0, 10))}</b><small>${esc(fDateTime(p.time))}</small></div><div class="p-amt">$${fmt(p.amt)}<span>+$${fmt(p.tier.reward)}</span></div></div>`).join("")
        : '<div class="empty"><i class="bi bi-people"></i>No eligible purchases yet</div>';

    const hist = Object.entries(withdrawalsData).map(([id, w]) => ({ id, ...(w || {}) })).sort((a, b2) => num(b2.requestedAt) - num(a.requestedAt));
    $("ofHistory").innerHTML = historyHtml(hist);

    // Withdraw panel
    const min = num(C.minWithdraw) || 1;
    let info, canForm = false;
    if (me.isBanned) info = ["error", "Your account is blocked. Please contact support."];
    else if (status === "UPCOMING") info = ["muted", "The offer has not started yet."];
    else if (status === "ACTIVE") info = ["muted", `Withdrawals open on ${fDateTime(WFROM)} (after the offer ends on ${fDate(END)}).`];
    else if (C.withdrawOpen === false) info = ["muted", "Offer withdrawals are not open yet. Please check back later."];
    else if (!withdrawOpenNow()) info = ["muted", `Withdrawals open on ${fDateTime(WFROM)}.`];
    else if (!rewardsReady) info = ["muted", "Calculating your final reward..."];
    else if (b.open) info = ["warn", `Your request of $${fmt(b.open.amount)} is ${String(b.open.status || "pending").toLowerCase()}. Please wait for the admin.`];
    else if (b.withdrawable >= min) { info = ["ok", `You can withdraw up to $${fmt(b.withdrawable)} USDT.`]; canForm = true; }
    else if (b.paid > 0) info = ["ok", "All your offer rewards have been paid."];
    else info = ["muted", "No reward available to withdraw."];
    $("ofInfo").className = "of-info " + info[0];
    $("ofInfo").textContent = info[1];
    $("ofForm").hidden = !canForm;
}

let lastWOpen = null;
function tickCountdown() {
    if (!C || !$("cdD")) return;
    const status = campaignStatus();
    const wOpen = withdrawOpenNow();
    if (lastWOpen !== null && wOpen !== lastWOpen) renderOffer();
    lastWOpen = wOpen;
    if (status !== lastStatus) {
        const prev = lastStatus;
        lastStatus = status;
        if (prev !== null) { rewardsReady = status !== "ENDED"; refreshRewards(true); }
        renderOffer();
    }
    const t = now();
    const target = status === "UPCOMING" ? START : END;
    const diff = Math.max(0, target - t);
    $("ofCount").hidden = status === "ENDED";
    $("ofCountLabel").textContent = status === "UPCOMING" ? `until the offer starts on ${fDateTime(START)}` : status === "ACTIVE" ? `left in the offer • ends ${fDateTime(END)}` : `Ended on ${fDate(END)} • withdrawal ${withdrawOpenNow() ? "open now" : "opens " + fDateTime(WFROM)}`;
    const p = (n) => String(n).padStart(2, "0");
    $("cdD").textContent = p(Math.floor(diff / 86400000));
    $("cdH").textContent = p(Math.floor((diff % 86400000) / 3600000));
    $("cdM").textContent = p(Math.floor((diff % 3600000) / 60000));
    $("cdS").textContent = p(Math.floor((diff % 60000) / 1000));
}

// ============================================================
// Render — Coming Soon (no active offer) + past history
// ============================================================
async function renderComingSoon() {
    $("offerRoot").innerHTML = `
    <section class="of-soon card-glass">
        <div class="soon-ico">🎁</div>
        <span class="soon-eyebrow">A new offer is on the way</span>
        <h2>Offer Coming Soon</h2>
        <p class="text-muted">Thank you for being part of the RND Staking community. Our next offer is being prepared — stay connected for updates.</p>
        <div class="soon-actions"><a href="dashboard.html" class="btn-primary-custom"><i class="bi bi-grid-1x2"></i> Go to Dashboard</a><a href="referrals.html" class="btn-outline-custom"><i class="bi bi-people"></i> My Referrals</a></div>
    </section>`;
}

// ============================================================
// Init
// ============================================================
let booted = false;
onAuthStateChanged(auth, async (user) => {
    if (!user) { window.location.replace("login.html"); return; }
    if (booted) return;
    booted = true;
    uid = user.uid;
    try {
        await loadMe();
        if (me.isBanned) {
            showToast("Your account is blocked. Please contact support.", "error");
            try { await signOut(auth); } catch (_) {}
            setTimeout(() => window.location.replace("login.html"), 1500);
            return;
        }
        await initServerTime();
        C = await loadActiveOffer().catch((e) => { console.warn("Offer settings not readable:", e.message); return builtInOffer(); });
        if (!C) { await renderComingSoon(); return; }
        P = `${OFFER_ROOT}/${C.id}`;
        START = C.start; END = C.end; WFROM = C.withdrawFrom;
        const h = document.querySelector(".topbar-title h1");
        if (h) h.textContent = C.title;
        const sub = document.querySelector(".topbar-title .topbar-sub");
        if (sub) sub.textContent = `${C.percent}% extra on every direct package${C.minPackage > 0 ? ` of $${fmt(C.minPackage).replace(/\.00$/, "")}+` : ""} • ${fDate(START)} – ${fDate(END)}`;
        document.title = `${C.name} - RND Staking`;

        lastStatus = campaignStatus();
        buildOfferShell();
        const c = campaignStatus() === "ENDED" ? readCache() : null;
        if (c) { earned = c.earned; rewardsReady = true; }
        listenWithdrawals();
        tickCountdown();
        renderOffer();
        timers.push(setInterval(tickCountdown, 1000));
        refreshRewards(false);
        timers.push(setInterval(() => {
            if (!document.hidden && campaignStatus() === "ACTIVE") refreshRewards(true);
        }, AUTO_REFRESH_MS));
    } catch (e) {
        console.error(e);
        $("offerRoot").innerHTML = `<div class="card-glass state-box"><i class="bi bi-wifi-off"></i><h4>Could not load the offer</h4><p class="text-muted">Please check your internet connection.</p><button type="button" class="btn-primary-custom" onclick="location.reload()"><i class="bi bi-arrow-clockwise"></i> Retry</button></div>`;
    }
});

// ============================================================
// App shell + dialog
// ============================================================
(function setupShell() {
    const panel = $("sidebarPanel"), overlay = $("sidebarOverlay"), toggle = $("sidebarToggle");
    const open = () => { panel?.classList.add("open"); overlay?.classList.add("active"); toggle?.setAttribute("aria-expanded", "true"); document.body.style.overflow = "hidden"; };
    const close = () => { panel?.classList.remove("open"); overlay?.classList.remove("active"); toggle?.setAttribute("aria-expanded", "false"); document.body.style.overflow = ""; };
    toggle?.addEventListener("click", open);
    $("bottomMenuBtn")?.addEventListener("click", open);
    $("sidebarClose")?.addEventListener("click", close);
    overlay?.addEventListener("click", close);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") { close(); $("offerConfirm")?.classList.remove("active"); } });
    window.addEventListener("resize", () => { if (window.innerWidth > 991) close(); });
    $("logoutBtnSidebar")?.addEventListener("click", async (e) => {
        e.preventDefault();
        try { await signOut(auth); } catch (err) { console.error("Logout error:", err); }
        window.location.replace("login.html");
    });
    $("cfCancel")?.addEventListener("click", () => $("offerConfirm").classList.remove("active"));
    $("cfClose")?.addEventListener("click", () => $("offerConfirm").classList.remove("active"));
    $("cfSubmit")?.addEventListener("click", submitWithdrawal);
})();

unsubs.push(onValue(ref(db, ".info/connected"), (snap) => {
    const el = $("liveIndicator");
    if (!el) return;
    const online = snap.val() === true;
    el.classList.toggle("offline", !online);
    const t = el.querySelector(".live-text");
    if (t) t.textContent = online ? "Live" : "Offline";
}));
window.addEventListener("pagehide", () => {
    unsubs.forEach((u) => { try { u(); } catch (_) {} });
    timers.forEach((t) => clearInterval(t));
});
