// =====================================================
// アクションハンドラー（Cloudflare Workers + D1 版）
//   server/lib/handlers.ts + auth.ts の D1 移植。
//   アクション名・リクエスト/レスポンスの形は Vercel 版と同一です。
// =====================================================

import type { ApiResult, RequestData, ApprovalStatus } from '../../server/lib/types';

export interface Env {
  DB: D1Database;
  SIGNUP_CODE?: string;
  ASSETS: Fetcher;
  BASIC_USER?: string; // 管理画面の Basic 認証（wrangler secret）
  BASIC_PASS?: string;
}

type Row = Record<string, any>;

const APPROVAL_TTL_SEC = 120;

// ---------- D1 ヘルパー ----------
const first = (db: D1Database, sql: string, ...p: unknown[]) => db.prepare(sql).bind(...p).first<Row>();
const all = async (db: D1Database, sql: string, ...p: unknown[]) =>
  (await db.prepare(sql).bind(...p).all<Row>()).results;
const run = (db: D1Database, sql: string, ...p: unknown[]) => db.prepare(sql).bind(...p).run();

export async function handle(data: RequestData, env: Env): Promise<ApiResult> {
  const db = env.DB;
  switch (data.action) {
    case 'createOrg':           return handleCreateOrg(db, env, data);
    case 'health':              return handleHealth(db, env);
    case 'login':               return handleLogin(db, data);
    case 'logout':              return handleLogout(db, data);
    case 'requestApproval':     return handleRequestApproval(db, data);
    case 'checkApproval':       return handleCheckApproval(db, data);
    case 'listRequests':        return handleListRequests(db, data);
    case 'respondRequest':      return handleRespondRequest(db, data);
    case 'getLogs':             return handleGetLogs(db, data);
    case 'register':            return handleRegister(db, data);
    case 'listUsers':           return handleListUsers(db, data);
    case 'deleteUser':          return handleDeleteUser(db, data);
    case 'setRegistrationCode': return handleSetRegistrationCode(db, data);
    case 'selfRegister':        return handleSelfRegister(db, data);
    default:                    return fail('不正なアクションです');
  }
}

// ---------- 認証（server/lib/auth.ts） ----------

interface AuthResult {
  ok: boolean;
  orgId?: string;
  orgName?: string;
  userId?: string;
  userName?: string;
  registrationCode?: string | null;
  message?: string;
}

async function getOrg(db: D1Database, orgId: string | undefined): Promise<Row | null> {
  const id = (orgId ?? '').trim();
  if (!id) return null;
  return first(db, 'select org_id, name, master_pass_hash, registration_code from organizations where org_id = ?', id);
}

async function authenticateUser(
  db: D1Database,
  orgId: string | undefined,
  userId: string | undefined,
  passwordHash: string | undefined,
): Promise<AuthResult> {
  if (!(orgId ?? '').trim()) return { ok: false, message: '組織IDが必要です' };
  if (!passwordHash) return { ok: false, message: 'パスワードが指定されていません' };

  const org = await getOrg(db, orgId);
  if (!org) return { ok: false, message: '組織が見つかりません' };

  if (passwordHash === org.master_pass_hash) {
    return {
      ok: true, orgId: org.org_id, orgName: org.name,
      userId: 'MASTER', userName: 'マスター', registrationCode: org.registration_code,
    };
  }

  const u = await first(
    db,
    'select user_id, user_name, hashed_password from users where org_id = ? and user_id = ?',
    org.org_id, (userId ?? '').trim(),
  );
  if (u && String(u.hashed_password).trim() === String(passwordHash).trim()) {
    return { ok: true, orgId: org.org_id, orgName: org.name, userId: u.user_id, userName: u.user_name };
  }
  return { ok: false, message: 'IDまたはパスワードが正しくありません' };
}

async function lookupUserName(db: D1Database, orgId: string, userId: string): Promise<string | null> {
  if (userId === 'MASTER') return 'マスター';
  const u = await first(db, 'select user_name from users where org_id = ? and user_id = ?', orgId, userId.trim());
  return u ? (u.user_name as string) : null;
}

// ---------- 組織作成 ----------

async function handleCreateOrg(db: D1Database, env: Env, data: RequestData): Promise<ApiResult> {
  const requiredCode = env.SIGNUP_CODE;
  if (requiredCode && (data.signupCode ?? '') !== requiredCode) {
    return fail('サインアップコードが正しくありません');
  }

  const name = (data.orgName ?? '').trim();
  const masterHash = (data.masterPasswordHash ?? '').trim();
  if (!name) return fail('組織名が必要です');
  if (!masterHash) return fail('マスターパスワードが必要です');

  const orgId = crypto.randomUUID();
  await run(db, 'insert into organizations (org_id, name, master_pass_hash) values (?, ?, ?)', orgId, name, masterHash);
  return ok('組織を作成しました', { orgId, orgName: name });
}

// ---------- login / logout ----------

async function handleLogin(db: D1Database, data: RequestData): Promise<ApiResult> {
  const auth = await authenticateUser(db, data.orgId, data.userId, data.passwordHash);
  if (!auth.ok) return fail(auth.message ?? '認証に失敗しました');

  await recordLog(db, auth.orgId!, auth.userId!, auth.userName ?? '', 'login');
  const extra: Record<string, unknown> = {
    orgId: auth.orgId,
    orgName: auth.orgName,
    userId: auth.userId,
    userName: auth.userName,
  };
  if (auth.userId === 'MASTER') extra.registrationCode = auth.registrationCode ?? '';
  return ok(auth.userId === 'MASTER' ? 'マスターで認証しました' : 'ログイン成功', extra);
}

async function handleLogout(db: D1Database, data: RequestData): Promise<ApiResult> {
  const orgId = (data.orgId ?? '').trim();
  if (!orgId) return fail('組織IDが必要です');
  if (!data.userId) return fail('ユーザー情報がありません');
  await recordLog(db, orgId, data.userId, data.userName ?? '', 'logout');
  return ok('ログアウト記録完了');
}

// ---------- モバイル承認フロー ----------

async function handleRequestApproval(db: D1Database, data: RequestData): Promise<ApiResult> {
  const orgId = (data.orgId ?? '').trim();
  const userId = (data.userId ?? '').trim();
  const deviceName = (data.deviceName ?? 'PC').trim();
  if (!orgId) return fail('組織IDが必要です');
  if (!userId) return fail('ユーザーIDが必要です');

  const userName = await lookupUserName(db, orgId, userId);
  if (userName === null) return fail('登録されていないユーザーIDです');

  const requestId = crypto.randomUUID();
  await run(
    db,
    "insert into approval_requests (request_id, org_id, user_id, user_name, device_name, status) values (?, ?, ?, ?, ?, 'pending')",
    requestId, orgId, userId, userName, deviceName,
  );
  return ok('承認リクエストを送信しました', { requestId, userName, expiresInSec: APPROVAL_TTL_SEC });
}

async function handleCheckApproval(db: D1Database, data: RequestData): Promise<ApiResult> {
  const orgId = (data.orgId ?? '').trim();
  const requestId = (data.requestId ?? '').trim();
  if (!orgId) return fail('組織IDが必要です');
  if (!requestId) return fail('requestId が必要です');

  const row = await first(db, 'select * from approval_requests where org_id = ? and request_id = ?', orgId, requestId);
  if (!row) return fail('リクエストが見つかりません', { status: 'expired' });

  return ok('OK', {
    status: effectiveStatus(row.status, row.created_at),
    userId: row.user_id,
    userName: row.user_name,
  });
}

async function handleListRequests(db: D1Database, data: RequestData): Promise<ApiResult> {
  const auth = await authenticateUser(db, data.orgId, data.userId, data.passwordHash);
  if (!auth.ok) return fail(auth.message ?? '認証に失敗しました');

  const cutoff = new Date(Date.now() - APPROVAL_TTL_SEC * 1000).toISOString();
  const isMaster = auth.userId === 'MASTER';
  const rows = await all(
    db,
    `select * from approval_requests
      where org_id = ? and status = 'pending' and created_at >= ? ${isMaster ? '' : 'and user_id = ?'}
      order by created_at desc`,
    ...(isMaster ? [auth.orgId, cutoff] : [auth.orgId, cutoff, auth.userId]),
  );

  const requests = rows.map((r) => ({
    requestId: r.request_id,
    userId: r.user_id,
    userName: r.user_name,
    deviceName: r.device_name,
    status: 'pending' as ApprovalStatus,
    createdAt: toIso(r.created_at),
  }));
  return ok('OK', { requests });
}

async function handleRespondRequest(db: D1Database, data: RequestData): Promise<ApiResult> {
  const auth = await authenticateUser(db, data.orgId, data.userId, data.passwordHash);
  if (!auth.ok) return fail(auth.message ?? '認証に失敗しました');

  const requestId = (data.requestId ?? '').trim();
  const decision = (data.decision ?? '').trim();
  if (!requestId) return fail('requestId が必要です');
  if (decision !== 'approve' && decision !== 'deny') {
    return fail('decision は approve か deny を指定してください');
  }

  const row = await first(db, 'select * from approval_requests where org_id = ? and request_id = ?', auth.orgId, requestId);
  if (!row) return fail('リクエストが見つかりません');

  const isMaster = auth.userId === 'MASTER';
  if (!isMaster && String(row.user_id).trim() !== String(auth.userId).trim()) {
    return fail('このリクエストに応答する権限がありません');
  }
  if (effectiveStatus(row.status, row.created_at) !== 'pending') {
    return fail('このリクエストは既に処理済みか期限切れです');
  }

  const newStatus = decision === 'approve' ? 'approved' : 'denied';
  await run(
    db,
    'update approval_requests set status = ?, responded_at = ? where org_id = ? and request_id = ?',
    newStatus, new Date().toISOString(), auth.orgId, requestId,
  );

  if (newStatus === 'approved') {
    await recordLog(db, auth.orgId!, row.user_id, row.user_name, 'login(mobile)');
  }
  return ok(newStatus === 'approved' ? '承認しました' : '拒否しました', { status: newStatus });
}

// ---------- ログ ----------

async function handleGetLogs(db: D1Database, data: RequestData): Promise<ApiResult> {
  const auth = await authenticateUser(db, data.orgId, data.userId, data.passwordHash);
  if (!auth.ok) return fail(auth.message ?? '認証に失敗しました');

  const limit = Math.min(Math.max(Number(data.limit) || 50, 1), 200);
  const isMaster = auth.userId === 'MASTER';
  const rows = await all(
    db,
    `select created_at, user_id, user_name, action from logs
      where org_id = ? ${isMaster ? '' : 'and user_id = ?'}
      order by created_at desc limit ?`,
    ...(isMaster ? [auth.orgId, limit] : [auth.orgId, auth.userId, limit]),
  );

  const logs = rows.map((r) => ({
    timestamp: toIso(r.created_at),
    userId: r.user_id,
    userName: r.user_name,
    action: r.action,
  }));
  return ok('OK', { logs });
}

// ---------- ユーザー管理（組織マスター権限） ----------

async function handleRegister(db: D1Database, data: RequestData): Promise<ApiResult> {
  const auth = await authenticateUser(db, data.orgId, data.userId, data.passwordHash);
  if (!auth.ok || auth.userId !== 'MASTER') return fail('管理者(マスター)権限が必要です');

  const newUserId = (data.newUserId ?? '').trim();
  const newUserName = (data.newUserName ?? '').trim();
  const newPasswordHash = (data.newPasswordHash ?? '').trim();
  if (!newUserId || !newPasswordHash) return fail('ユーザーIDとパスワードが必要です');
  if (newUserId === 'MASTER') return fail('MASTER は予約済みIDです');

  await run(
    db,
    `insert into users (org_id, user_id, user_name, hashed_password) values (?, ?, ?, ?)
     on conflict (org_id, user_id) do update set
       user_name = excluded.user_name,
       hashed_password = excluded.hashed_password,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    auth.orgId, newUserId, newUserName, newPasswordHash,
  );
  return ok('ユーザーを登録しました', { userId: newUserId });
}

async function handleListUsers(db: D1Database, data: RequestData): Promise<ApiResult> {
  const auth = await authenticateUser(db, data.orgId, data.userId, data.passwordHash);
  if (!auth.ok || auth.userId !== 'MASTER') return fail('管理者(マスター)権限が必要です');

  const rows = await all(
    db,
    'select user_id, user_name, created_at from users where org_id = ? order by created_at asc',
    auth.orgId,
  );
  const users = rows.map((r) => ({ userId: r.user_id, userName: r.user_name, createdAt: toIso(r.created_at) }));
  return ok('OK', { users });
}

async function handleDeleteUser(db: D1Database, data: RequestData): Promise<ApiResult> {
  const auth = await authenticateUser(db, data.orgId, data.userId, data.passwordHash);
  if (!auth.ok || auth.userId !== 'MASTER') return fail('管理者(マスター)権限が必要です');

  const target = (data.targetUserId ?? '').trim();
  if (!target) return fail('対象ユーザーIDが必要です');
  if (target === 'MASTER') return fail('MASTER は削除できません');

  await run(db, 'delete from users where org_id = ? and user_id = ?', auth.orgId, target);
  return ok('ユーザーを削除しました', { userId: target });
}

async function handleSetRegistrationCode(db: D1Database, data: RequestData): Promise<ApiResult> {
  const auth = await authenticateUser(db, data.orgId, data.userId, data.passwordHash);
  if (!auth.ok || auth.userId !== 'MASTER') return fail('管理者(マスター)権限が必要です');

  const code = (data.registrationCode ?? '').trim();
  await run(db, 'update organizations set registration_code = ? where org_id = ?', code || null, auth.orgId);
  return ok(code ? '登録コードを設定しました' : '登録フォームを無効にしました', { registrationCode: code });
}

// ---------- 組織ごとの登録フォーム（自己登録・認証不要） ----------

async function handleSelfRegister(db: D1Database, data: RequestData): Promise<ApiResult> {
  const orgId = (data.orgId ?? '').trim();
  if (!orgId) return fail('組織IDが必要です');

  const org = await getOrg(db, orgId);
  if (!org) return fail('組織が見つかりません');

  const code = (org.registration_code ?? '').trim();
  if (!code) return fail('この組織はフォーム登録が無効です。管理者にご連絡ください。');
  if ((data.registrationCode ?? '').trim() !== code) return fail('登録コードが正しくありません。');

  const userId = (data.userId ?? '').trim();
  const userName = (data.userName ?? '').trim();
  const passwordHash = (data.passwordHash ?? '').trim();
  if (!userId || !passwordHash) return fail('ユーザーIDとパスワードは必須です。');
  if (userId === 'MASTER') return fail('このユーザーIDは使用できません。');

  // 既存IDは上書きさせない（他人のパスワードを変えられないように）
  const existing = await first(db, 'select user_id from users where org_id = ? and user_id = ?', orgId, userId);
  if (existing) return fail('そのユーザーIDは既に登録されています。管理者にご連絡ください。');

  await run(
    db,
    'insert into users (org_id, user_id, user_name, hashed_password) values (?, ?, ?, ?)',
    orgId, userId, userName, passwordHash,
  );
  return ok('登録が完了しました。', { userId });
}

// ---------- ヘルス（導入状態・認証不要） ----------

async function handleHealth(db: D1Database | undefined, env: Env): Promise<ApiResult> {
  const envConfigured = Boolean(db);
  const signupCodeRequired = Boolean(env.SIGNUP_CODE);
  let tablesReady = false;
  let dbError: string | undefined;

  if (db) {
    try {
      await first(db, 'select org_id from organizations limit 1');
      tablesReady = true;
    } catch (e) {
      dbError = e instanceof Error ? e.message : String(e);
    }
  }
  return { success: true, message: 'OK', envConfigured, tablesReady, signupCodeRequired, dbError };
}

// ---------- helpers ----------

async function recordLog(db: D1Database, orgId: string, userId: string, userName: string, action: string): Promise<void> {
  await run(db, 'insert into logs (org_id, user_id, user_name, action) values (?, ?, ?, ?)', orgId, userId, userName ?? '', action);
}

function ok(message: string, extra?: Record<string, unknown>): ApiResult {
  return { success: true, message, ...(extra ?? {}) };
}
function fail(message: string, extra?: Record<string, unknown>): ApiResult {
  return { success: false, message, ...(extra ?? {}) };
}

function effectiveStatus(status: string, createdAt: string): ApprovalStatus {
  if (status === 'pending' && Date.now() - new Date(createdAt).getTime() > APPROVAL_TTL_SEC * 1000) return 'expired';
  return status as ApprovalStatus;
}
function toIso(d: string): string {
  const date = new Date(d);
  return isNaN(date.getTime()) ? String(d) : date.toISOString();
}
