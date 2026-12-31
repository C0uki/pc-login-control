// =====================================================
// API クライアント
//   組織は組織コード（XXXX-XXXX）、ログイン後はトークンで指定する。
// =====================================================

import { API_URL, REQUEST_TIMEOUT_MS, ONLINE_CHECK_URL } from './config';
import { hashPassword } from './crypto';
import type {
  BaseResult,
  CheckApprovalResult,
  GetLogsResult,
  ListRequestsResult,
  LoginResult,
  OrgInfoResult,
  RequestApprovalResult,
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

/** ID + 平文パスワードでログイン。利用ログに残るのは client が 'pc' のときだけ */
export function login(
  client: 'pc' | 'mobile',
  orgCode: string,
  userId: string,
  password: string,
  totp = '',
): Promise<LoginResult> {
  return postToApi<LoginResult>({
    action: 'login',
    client,
    orgId: orgCode,
    userId,
    passwordHash: hashPassword(password),
    totp,
  });
}

/** ログアウト（PC の場合は利用終了として記録される） */
export function logout(token: string): Promise<BaseResult> {
  return postToApi<BaseResult>({ action: 'logout', token });
}

/** 管理者パスワードの確認。端末の設定変更を許可するときに使う（利用ログには残らない） */
export async function verifyAdmin(orgCode: string, password: string): Promise<BaseResult> {
  const r = await login('mobile', orgCode, 'MASTER', password);
  if (r.token) logout(r.token).catch(() => {});
  return r;
}

// ------- スマホ承認（PC 側） -------

export function requestApproval(
  orgCode: string,
  userId: string,
  deviceName: string,
): Promise<RequestApprovalResult> {
  return postToApi<RequestApprovalResult>({
    action: 'requestApproval',
    orgId: orgCode,
    userId,
    deviceName,
  });
}

export function checkApproval(orgCode: string, requestId: string): Promise<CheckApprovalResult> {
  return postToApi<CheckApprovalResult>({ action: 'checkApproval', orgId: orgCode, requestId });
}

export function cancelApproval(orgCode: string, requestId: string): Promise<BaseResult> {
  return postToApi<BaseResult>({ action: 'cancelApproval', orgId: orgCode, requestId });
}

// ------- スマホ承認（スマホ側） -------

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

// ------- オンライン判定 -------

/** インターネット接続の簡易チェック */
export async function checkOnline(): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    await fetch(ONLINE_CHECK_URL, { method: 'GET', signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
