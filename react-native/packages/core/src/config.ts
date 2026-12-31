// =====================================================
// 共通設定
//   組織コードはアプリの初回起動時に入力するため、ここには書きません。
// =====================================================

/** API の URL（全組織で共通） */
export const API_URL = 'https://pc-login-control.c0uki.com/api';

/** API へのリクエストタイムアウト(ms) */
export const REQUEST_TIMEOUT_MS = 10_000;

/** スマホ承認のポーリング間隔(ms) */
export const APPROVAL_POLL_INTERVAL_MS = 2_500;

/** スマホ承認の待機タイムアウト(ms)。サーバー側の期限と同じ */
export const APPROVAL_TIMEOUT_MS = 120_000;

/** オンライン判定に使う軽量エンドポイント（204を返す） */
export const ONLINE_CHECK_URL = 'https://www.google.com/generate_204';
