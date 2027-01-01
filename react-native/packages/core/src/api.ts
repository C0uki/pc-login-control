// =====================================================
// API クライアント
//   組織は組織コード（XXXX-XXXX）、ログイン後はトークンで指定する。
// =====================================================

import { API_URL, REQUEST_TIMEOUT_MS } from './config';
import { hashPassword } from './crypto';
import type {
  BaseResult,
  GetLogsResult,
  ListRequestsResult,
  LoginResult,
  OrgInfoResult,
} from './types';

async function postToApi<T extends BaseResult>(
  payload: Record<string, unknown>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await res.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error('サーバーの応答を読み取れませんでした。時間をおいてお試しください。');
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('タイムアウトしました。ネットワークを確認してください。');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ------- 組織 -------

/** 組織コードを確認し、組織名を取得する（初回設定用） */
export function getOrgInfo(orgCode: string): Promise<OrgInfoResult> {
  return postToApi<OrgInfoResult>({ action: 'orgInfo', orgId: orgCode });
}

// ------- 認証 -------

/** ID + 平文パスワードでログイン */
export function login(
  orgCode: string,
  userId: string,
  password: string,
  totp = '',
): Promise<LoginResult> {
  return postToApi<LoginResult>({
    action: 'login',
    client: 'mobile',
    orgId: orgCode,
    userId,
    passwordHash: hashPassword(password),
    totp,
  });
}

/** ログアウト */
export function logout(token: string): Promise<BaseResult> {
  return postToApi<BaseResult>({ action: 'logout', token });
}

// ------- スマホ承認 -------

export function listRequests(token: string): Promise<ListRequestsResult> {
  return postToApi<ListRequestsResult>({ action: 'listRequests', token });
}

export function respondRequest(
  token: string,
  requestId: string,
  decision: 'approve' | 'deny',
): Promise<BaseResult> {
  return postToApi<BaseResult>({ action: 'respondRequest', token, requestId, decision });
}

// ------- ログ -------

export function getLogs(token: string, limit = 50): Promise<GetLogsResult> {
  return postToApi<GetLogsResult>({ action: 'getLogs', token, limit });
}
