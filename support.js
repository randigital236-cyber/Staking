// ============================================================
// SUPPORT.JS — v3 (2026 redesign) — Support Center
// ------------------------------------------------------------
// Tickets stay in the SAME separate support project as before
// (mywebsite-600d3 → support_tickets), so the admin side keeps working.
// The login check uses the main RND project (rnd2-70080), read-only.
//
// v3 changes (vs v2):
//   [SECURITY] Ticket text and admin replies are shown as plain text
//              (v2 inserted them as HTML → a ticket could run code).
//   [PRIVACY]  Logged-in users see ONLY their own tickets (User ID filled
//              from the login). Logged-out users must enter User ID AND the
//              email used on the ticket — v2 showed anyone's tickets for
//              any typed User ID.
//   [COST]     One listener at a time, closed before a new one (v2 opened a
//              new listener on every key press and never closed them).
//   [SPAM]     Length limits, 60-second gap between tickets, double-submit
//              guard.
//   Honest note: the support database itself has its own rules; this page
//   cannot make that database private by itself.
// ============================================================
import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged } from "firebase/auth";
import { getDatabase, ref, push, set, get, onValue, query, orderByChild, equalTo } from "firebase/database";

// Main RND project (login + profile name/email only)
const mainApp = initializeApp({
    apiKey: "AIzaSyAz-TLmOhiy-_vHHmIjW8gyIOqTR_PT9o0",
    authDomain: "rnd2-70080.firebaseapp.com",
    databaseURL: "https://rnd2-70080-default-rtdb.asia-southeast1.firebasedatabase.app",
    projectId: "rnd2-70080",
    storageBucket: "rnd2-70080.firebasestorage.app",
    messagingSenderId: "468625887938",
    appId: "1:468625887938:web:5cb4ddbcf31b6fc0a4615b",
    measurementId: "G-ELVJD5NQKB"
});
const auth = getAuth(mainApp);
const mainDb = getDatabase(mainApp);

// Support project (unchanged)
const supportApp = initializeApp({
    apiKey: "AIzaSyBshAGZScyo7PJegLHMzORbkkrCLGD6U5s",
    authDomain: "mywebsite-600d3.firebaseapp.com",
    databaseURL: "https://mywebsite-600d3-default-rtdb.asia-southeast1.firebasedatabase.app",
    projectId: "mywebsite-600d3",
    storageBucket: "mywebsite-600d3.firebasestorage.app",
    messagingSenderId: "584485288598",
    appId: "1:584485288598:web:01856eaa18ba5ada49e0b7",
    measurementId: "G-GQ9J9QH42J"
}, "supportApp");
const db = getDatabase(supportApp);

const LIMITS = { userId: 64, name: 60, email: 100, subject: 120, message: 2000 };
const COOLDOWN_MS = 60 * 1000;
const LAST_KEY = "rnd_support_last_submit";

const $ = (id) => document.getElementById(id);
let me = null;               // { uid, name, email } when logged in
let unsubTickets = null;
let prevState = new Map();
let viewing = null;          // { userId, email|null }
let submitting = false;

// ============================================================
// Helpers
// ============================================================
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clean = (v, max) => String(v || "").replace(/\u0000/g, "").trim().slice(0, max);
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
const KEY_SAFE = /^[A-Za-z0-9_-]{3,64}$/;

function showToast(message, type = "success") {
    const c = $("toastContainer");
    if (!c) return;
    const t = document.createElement("div");
    t.className = `toast-custom ${type === "error" ? "error" : "success"}`;
    const i = document.createElement("i");
    i.className = "bi " + (type === "error" ? "bi-exclamation-triangle-fill text-danger" : type === "info" ? "bi-bell-fill text-success" : "bi-check-circle-fill text-success");
    const s = document.createElement("span");
    s.className = "toast-msg";
    s.textContent = message;
    t.append(i, s);
    while (c.children.length >= 3) c.firstElementChild.remove();
    c.appendChild(t);
    setTimeout(() => { t.style.opacity = "0"; setTimeout(() => t.remove(), 300); }, 6000);
}

function ticketNumber() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    const rnd = (crypto.getRandomValues ? crypto.getRandomValues(new Uint16Array(1))[0] : Math.floor(Math.random() * 65535)) % 10000;
    return `RND-${String(d.getFullYear()).slice(-2)}${p(d.getMonth() + 1)}${p(d.getDate())}-${String(rnd).padStart(4, "0")}`;
}

function fmtTime(t) {
    return t ? new Date(t).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
}

function setCounter() {
    const n = $("supportMessage").value.length;
    $("msgCount").textContent = `${n} / ${LIMITS.message}`;
}

// ============================================================
// Tickets list (one listener at a time)
// ============================================================
function stopTickets() {
    if (unsubTickets) { try { unsubTickets(); } catch (_) {} unsubTickets = null; }
    prevState = new Map();
}

function placeholder(html) {
    $("ticketsList").innerHTML = `<div class="empty">${html}</div>`;
}

function watchTickets(userId, emailFilter) {
    if (!KEY_SAFE.test(userId)) { placeholder('<i class="bi bi-person-x"></i>Please enter a valid User ID.'); return; }
    if (viewing && viewing.userId === userId && viewing.email === emailFilter && unsubTickets) return;
    stopTickets();
    viewing = { userId, email: emailFilter };
    placeholder('<span class="spinner-border spinner-border-sm"></span> Loading tickets...');
    let first = true;
    unsubTickets = onValue(query(ref(db, "support_tickets"), orderByChild("userId"), equalTo(userId)), (snap) => {
        const list = [];
        snap.forEach((c) => {
            const v = c.val();
            if (!v || typeof v !== "object") return;
            if (String(v.userId || "") !== userId) return;          // extra safety: only this User ID
            if (emailFilter && String(v.email || "").trim().toLowerCase() !== emailFilter) return;
            list.push({ id: c.key, ...v });
        });
        list.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        if (!first) notifyChanges(list);
        list.forEach((t) => prevState.set(t.id, { r: t.adminReply || "", s: t.status || "open" }));
        first = false;
        renderTickets(list);
    }, (err) => {
        console.error("Tickets error:", err);
        placeholder('<i class="bi bi-wifi-off"></i>Could not load tickets. Please try again.');
    });
}

function notifyChanges(list) {
    for (const t of list) {
        const p = prevState.get(t.id);
        if (!p) continue;
        if (t.adminReply && t.adminReply !== p.r) showToast(`New reply from support: ${String(t.subject || "your ticket").slice(0, 60)}`, "info");
        else if ((t.status || "open") !== p.s) showToast(`Ticket ${t.ticketNumber || ""} is now ${t.status}`, "info");
    }
}

function renderTickets(list) {
    $("ticketCount").textContent = list.length ? `${list.length}` : "";
    if (!list.length) {
        placeholder('<i class="bi bi-inbox"></i>No tickets yet. Create one using the form.');
        return;
    }
    $("ticketsList").innerHTML = list.map((t) => {
        const st = String(t.status || "open").toLowerCase().replace(/[^a-z_-]/g, "") || "open";
        const no = t.ticketNumber || "#" + String(t.id).slice(0, 8);
        const when = t.timestamp ? fmtTime(t.timestamp) : (t.date || "");
        return `
        <article class="tk">
            <div class="tk-head">
                <div class="tk-tags"><span class="tk-st ${esc(st)}">${esc(st.replace(/_/g, " "))}</span><span class="tk-cat">${esc(t.category || "General")}</span></div>
                <span class="tk-no">${esc(no)}</span>
            </div>
            <h3 class="tk-sub">${esc(t.subject || "No subject")}</h3>
            <p class="tk-msg">${esc(t.message || "")}</p>
            <div class="tk-date">${esc(when)}</div>
            ${t.adminReply ? `<div class="tk-reply"><div class="tk-reply-l"><i class="bi bi-headset"></i> Support reply${t.adminReplyDate ? ` · ${esc(fmtTime(t.adminReplyDate))}` : ""}</div><p>${esc(t.adminReply)}</p></div>` : `<div class="tk-wait"><i class="bi bi-hourglass-split"></i> Waiting for support reply</div>`}
        </article>`;
    }).join("");
}

// ============================================================
// Submit
// ============================================================
async function submitTicket(e) {
    e.preventDefault();
    if (submitting) return;
    const userId = me ? me.uid : clean($("supportUserId").value, LIMITS.userId);
    const name = clean($("supportName").value, LIMITS.name);
    const email = clean($("supportEmail").value, LIMITS.email).toLowerCase();
    const category = $("supportCategory").value;
    const subject = clean($("supportSubject").value, LIMITS.subject);
    const message = clean($("supportMessage").value, LIMITS.message);

    const err = (m) => { $("formMsg").textContent = m; $("formMsg").className = "form-msg show error"; };
    $("formMsg").className = "form-msg";
    if (!KEY_SAFE.test(userId)) return err("Please enter your correct User ID (from Dashboard / Profile).");
    if (name.length < 2) return err("Please enter your name.");
    if (!isEmail(email)) return err("Please enter a valid email address.");
    if (!category) return err("Please choose a category.");
    if (subject.length < 3) return err("Please enter a short subject.");
    if (message.length < 10) return err("Please describe the issue (at least 10 characters).");

    let last = 0;
    try { last = Number(localStorage.getItem(LAST_KEY)) || 0; } catch (_) {}
    const wait = COOLDOWN_MS - (Date.now() - last);
    if (wait > 0) return err(`Please wait ${Math.ceil(wait / 1000)} seconds before sending another ticket.`);

    submitting = true;
    const btn = $("submitBtn");
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> Sending...';
    const no = ticketNumber();
    try {
        const data = {
            userId, name, email, category, subject, message,
            status: "open",
            ticketNumber: no,
            timestamp: Date.now(),
            date: new Date().toLocaleString("en-IN", { day: "2-digit", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: true }),
            adminReply: null,
            adminReplyDate: null,
            loggedIn: !!me,
            source: "support_v3"
        };
        await set(push(ref(db, "support_tickets")), data);
        try { localStorage.setItem(LAST_KEY, String(Date.now())); } catch (_) {}
        $("supportSubject").value = "";
        $("supportMessage").value = "";
        $("supportCategory").value = "";
        setCounter();
        $("doneNo").textContent = no;
        $("doneBox").hidden = false;
        $("formMsg").className = "form-msg";
        showToast(`Ticket ${no} sent!`);
        if (!me) { $("trackUserId").value = userId; $("trackEmail").value = email; }
        watchTickets(userId, me ? null : email);
    } catch (error) {
        console.error("Ticket error:", error);
        err("Could not send the ticket. Check your internet and try again.");
    } finally {
        submitting = false;
        btn.disabled = false;
        btn.innerHTML = '<i class="bi bi-send"></i> Submit Ticket';
    }
}

// ============================================================
// Logged-in / guest modes
// ============================================================
function setGuestMode() {
    me = null;
    document.body.classList.remove("is-user");
    $("supportUserId").readOnly = false;
    $("supportEmail").readOnly = false;
    $("topAction").innerHTML = '<a href="login.html" class="btn-outline-custom"><i class="bi bi-box-arrow-in-right"></i> Login</a>';
    $("trackForm").hidden = false;
    placeholder('<i class="bi bi-search"></i>Enter your User ID and the email used on the ticket to see your tickets.');
}

async function setUserMode(user) {
    me = { uid: user.uid, name: "", email: user.email || "" };
    try {
        const [n, e] = await Promise.all([get(ref(mainDb, `users/${user.uid}/name`)), get(ref(mainDb, `users/${user.uid}/email`))]);
        me.name = typeof n.val() === "string" ? n.val() : "";
        if (typeof e.val() === "string" && e.val()) me.email = e.val();
    } catch (err) { console.warn("Profile read skipped:", err); }
    document.body.classList.add("is-user");
    $("supportUserId").value = user.uid;
    $("supportUserId").readOnly = true;
    if (!$("supportName").value) $("supportName").value = me.name;
    $("supportEmail").value = me.email;
    $("supportEmail").readOnly = !!me.email;
    $("topAction").innerHTML = '<a href="dashboard.html" class="btn-primary-custom"><i class="bi bi-grid-1x2"></i> Dashboard</a>';
    $("trackForm").hidden = true;
    watchTickets(user.uid, null);
}

// ============================================================
// Init
// ============================================================
$("supportForm").addEventListener("submit", submitTicket);
$("supportMessage").addEventListener("input", setCounter);
$("trackForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const uid = clean($("trackUserId").value, LIMITS.userId);
    const email = clean($("trackEmail").value, LIMITS.email).toLowerCase();
    if (!KEY_SAFE.test(uid)) return showToast("Please enter a valid User ID.", "error");
    if (!isEmail(email)) return showToast("Please enter the email used on your ticket.", "error");
    watchTickets(uid, email);
});
$("doneClose")?.addEventListener("click", () => { $("doneBox").hidden = true; });
Object.entries({ supportUserId: "userId", supportName: "name", supportEmail: "email", supportSubject: "subject", supportMessage: "message" })
    .forEach(([id, k]) => { const el = $(id); if (el) el.maxLength = LIMITS[k]; });
setCounter();

let authSeen = false;
onAuthStateChanged(auth, (user) => {
    if (authSeen && !!user === !!me) return;
    authSeen = true;
    stopTickets();
    viewing = null;
    if (user) setUserMode(user); else setGuestMode();
});

window.addEventListener("pagehide", stopTickets);
