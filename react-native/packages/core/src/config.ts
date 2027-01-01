// =====================================================
// 共通設定
//   組織コードはアプリの初回起動時に入力するため、ここには書きません。
// =====================================================

/** API の URL（全組織で共通） */
export const API_URL = 'https://pc-login-control.c0uki.com/api';

/** API へのリクエストタイムアウト(ms) */
export const REQUEST_TIMEOUT_MS = 10_000;

/** 承認依頼を確認する間隔(ms) */
export const APPROVAL_POLL_INTERVAL_MS = 2_500;
