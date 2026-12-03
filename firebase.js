// ============================================================
// RND STAKING - SHARED FIREBASE SETUP (v2)
// Same project (rnd2-70080), same config.
// - Safe to load on any page: reuses the app if it already exists
//   (no "duplicate app" error).
// - Exports the extra helpers used by the new code (increment, limits).
// ============================================================
import { initializeApp, getApps, getApp } from "firebase/app";
import { getAuth } from "firebase/auth";
import {
    getDatabase,
    ref,
    get,
    update,
    set,
    push,
    runTransaction,
    onValue,
    remove,
    query,
    orderByChild,
    orderByKey,
    equalTo,
    limitToFirst,
    limitToLast,
    startAt,
    endAt,
    increment,
    serverTimestamp
} from "firebase/database";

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

const app = getApps().some((a) => a.name === "[DEFAULT]") ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

export {
    app,
    auth,
    db,
    ref,
    get,
    update,
    set,
    push,
    runTransaction,
    onValue,
    remove,
    query,
    orderByChild,
    orderByKey,
    equalTo,
    limitToFirst,
    limitToLast,
    startAt,
    endAt,
    increment,
    serverTimestamp
};
