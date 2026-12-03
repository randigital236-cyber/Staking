// ============================================================
// RND STAKING - WALLET / DEPOSIT CONFIG (v2)
// Used by deposit.js and verifyTransaction.js.
// ⚠️ Addresses are UNCHANGED. Do not edit them unless the company
//    deposit wallet really changes.
// ============================================================
export const WALLET_CONFIG = {
    // Official USDT (BEP20) contract on BNB Smart Chain
    USDT_CONTRACT: "0x55d398326f99059fF775485246999027B3197955",

    // USDT on BSC uses 18 decimals
    USDT_DECIMALS: 18,

    // BNB Smart Chain mainnet
    CHAIN_ID: 56,
    NETWORK_NAME: "BNB Smart Chain (BEP20)",
    EXPLORER_TX_URL: "https://bscscan.com/tx/",

    // Company deposit wallet address
    DEPOSIT_WALLET: "0xe757c330D267784F190e79e0Ec0dC5d30ad6eFA4",

    // Minimum deposit: 0 = any amount is accepted (1 USDT, 0.10 USDT ...)
    MIN_DEPOSIT: 0,

    // Minimum confirmations required
    MIN_CONFIRMATIONS: 3,

    // RPC timeout in milliseconds (per node)
    RPC_TIMEOUT: 10000,

    // Auto-polling interval in milliseconds
    POLLING_INTERVAL: 15000, // 15 seconds

    // Maximum polling attempts
    MAX_POLLING_ATTEMPTS: 60, // 15 minutes

    // A lock with no heartbeat for this long can be resumed by the same user
    LOCK_HEARTBEAT_TIMEOUT: 45000, // 45 seconds

    // Stale lock cleanup timeout (10 minutes)
    STALE_LOCK_TIMEOUT: 10 * 60 * 1000,

    // BSC RPC endpoints (tried in order; all are checked before "not found")
    RPC_ENDPOINTS: [
        "https://bsc-dataseed.binance.org",
        "https://bsc.publicnode.com",
        "https://rpc.ankr.com/bsc",
        "https://bsc-dataseed1.defibit.io",
        "https://bsc-dataseed1.ninicoin.io"
    ]
};
