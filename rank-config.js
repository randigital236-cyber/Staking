// ============================================================
// RND STAKING - RANK CONFIG (ONE central place)
// Used by rank-reward.js (user page) and rank-reward-admin.js.
// Change a number here and BOTH pages use the new value.
//
//  minBusiness = required Team Business (USDT)       — unchanged
//  minPackage  = own package condition — REMOVED 11 Dec 2026 (0 for every rank).
//                The earning limit (admin panel) now controls rank rewards.
//  reward      = reward credited ONCE to the Deposit Wallet — unchanged
// ============================================================
export const RANK_LEVELS = [
    { key: 'member',          rank: 'Member',           minBusiness: 0,      minPackage: 0,   reward: 0,    icon: '👤', order: 0 },
    { key: 'executive',       rank: 'Executive',        minBusiness: 3000,   minPackage: 0, reward: 100,  icon: '📈', order: 1 },
    { key: 'seniorExecutive', rank: 'Senior Executive', minBusiness: 10000,  minPackage: 0, reward: 200,  icon: '⭐', order: 2 },
    { key: 'manager',         rank: 'Manager',          minBusiness: 25000,  minPackage: 0, reward: 500,  icon: '👔', order: 3 },
    { key: 'seniorManager',   rank: 'Senior Manager',   minBusiness: 50000,  minPackage: 0, reward: 1000, icon: '🏆', order: 4 },
    { key: 'diamond',         rank: 'Diamond',          minBusiness: 100000, minPackage: 0, reward: 2500, icon: '💎', order: 5 }
];

// Package statuses that count as a real, verified purchase
export const QUALIFYING_PACKAGE_STATUSES = ['active', 'completed'];

// Sum of the user's own qualifying package purchases (each package counted once)
export function calcPackageInvestment(packages) {
    let total = 0;
    let count = 0;
    for (const p of Object.values(packages || {})) {
        if (!p || typeof p !== 'object') continue;
        const status = String(p.status || '').toLowerCase();
        if (!QUALIFYING_PACKAGE_STATUSES.includes(status)) continue;   // failed / refunded / cancelled not counted
        if (p.refunded === true) continue;
        const amt = Number(p.totalAmount ?? p.usdtAmount);
        if (!Number.isFinite(amt) || amt <= 0) continue;
        total += amt;
        count++;
    }
    return { total: Math.round(total * 100) / 100, count };
}

// Rank title shown on dashboard = Team Business only (unchanged behaviour)
export function rankByBusiness(teamBusiness) {
    const b = Number(teamBusiness) || 0;
    let cur = RANK_LEVELS[0];
    for (const l of RANK_LEVELS) if (b >= l.minBusiness) cur = l;
    return cur;
}

// Full status of one rank for a user
export function rankStatus(level, teamBusiness, packageInvestment, completed) {
    const tb = Number(teamBusiness) || 0;
    const pi = Number(packageInvestment) || 0;
    const businessOk = tb >= level.minBusiness;
    const packageOk = pi >= level.minPackage;
    const businessLeft = Math.max(0, level.minBusiness - tb);
    const packageLeft = Math.max(0, Math.round((level.minPackage - pi) * 100) / 100);
    let state;
    if (completed) state = 'achieved';
    else if (businessOk && packageOk) state = 'eligible';
    else if (businessOk && !packageOk) state = 'package_pending';
    else if (!businessOk && packageOk) state = 'business_pending';
    else state = 'both_pending';
    return { businessOk, packageOk, businessLeft, packageLeft, state };
}

export const STATE_LABELS = {
    achieved: 'Reward Credited',
    held: 'On Hold',
    eligible: 'Eligible for Reward',
    package_pending: 'Package Requirement Pending',
    business_pending: 'Team Business Pending',
    both_pending: 'Business & Package Pending'
};
