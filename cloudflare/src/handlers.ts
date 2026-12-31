// =====================================================
// アクションハンドラー（Cloudflare Workers + D1）
//   POST /api { action, ... } → { success, message, ... }
//   orgId には組織コード（8文字）と従来の組織ID（UUID）のどちらも指定できます。
// =====================================================

import type { ApiResult, ApprovalStatus, RequestData } from './types';
import {
  all, clearLimit, exceeded, first, hashForStorage, hit, isoAfter, randomToken, refund, run, sha256Hex,
  verifyPassword, type Limit, type Row,
} from './security';

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  BASIC_USER?: string; // 管理画面の Basic 認証（wrangler secret）
  BASIC_PASS?: string;
}

type Kind = 'web' | 'mobile' | 'pc';

const APPROVAL_TTL_SEC = 120;
const MIN = 60;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SESSION_TTL_SEC: Record<Kind, number> = { web: 12 * HOUR, mobile: 90 * DAY, pc: 30 * DAY };
const MAX_AUTO_LOCK_MINUTES = 240;
const TOO_MANY = '試行回数が多すぎます。しばらく待ってからもう一度お試しください。';

// 利用者にそのまま見せてよい失敗
class ApiError extends Error {
  constructor(message: string, readonly extra?: Partial<ApiResult>) { super(message); }
}

const ACTIONS: Record<string, (c: Ctx) => Promise<ApiResult>> = {
  health, createOrg, orgInfo, login, logout,
  requestApproval, checkApproval, cancelApproval, listRequests, respondRequest,
  getLogs, listUsers, register, updateUser, deleteUser,
  getOrg: getOrgSettings, setRegistrationCode, setAutoLock, selfRegister,
};

interface Ctx {
  db: D1Database; data: RequestData; ip: string;
  /** 管理画面の Basic 認証を通った、同じサイトからの操作か */
  operator: () => Promise<boolean>;
}

export async function handle(data: RequestData, env: Env, ip: string, operator: Ctx['operator']): Promise<ApiResult> {
  const action = str(data.action);
  if (!Object.hasOwn(ACTIONS, action)) return { success: false, message: '不正なアクションです' };
  try {
    return await ACTIONS[action]({ db: env.DB, data, ip, operator });
  } catch (e) {
    if (e instanceof ApiError) return { success: false, message: e.message, ...e.extra };
    throw e;
  }
}

// ---------- 入力の検証 ----------

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

function text(v: unknown, label: string, max: number, required = true): string {
  const s = str(v);
  if (required && !s) throw new ApiError(`${label}を入力してください`);
  if (s.length > max) throw new ApiError(`${label}は${max}文字以内で入力してください`);
  return s;
}

function passHash(v: unknown): string {
  const s = str(v).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(s)) throw new ApiError('パスワードを入力してください');
  return s;
}

function newUserId(v: unknown): string {
  const id = text(v, 'ユーザーID', 64);
  if (id.toUpperCase() === 'MASTER') throw new ApiError('このユーザーIDは使用できません');
  return id;
}

// ---------- 組織 ----------

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newOrgCode = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => CODE_CHARS[b & 31]).join('');
const formatCode = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;

/** 組織コードまたは組織IDから組織を引く。存在しないコードの総当たりは IP ごとに制限する */
async function findOrg({ db, data, ip }: Ctx): Promise<Row> {
  const id = str(data.orgId);
  if (!id) throw new ApiError('組織コードを入力してください');
  const limit: Limit = { key: `org:${ip}`, max: 20, windowSec: 10 * MIN };
  if (await exceeded(db, limit)) throw new ApiError(TOO_MANY);

  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id);
  const org = isUuid
    ? await first(db, 'select * from organizations where org_id = ?', id.toLowerCase())
    : await first(
        db, 'select * from organizations where org_code = ?',
        id.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, ''),
      );
  if (!org) {
    await hit(db, limit);
    throw new ApiError('組織が見つかりません。組織コードを確認してください。');
  }
  return org;
}

/** 組織の作成は、管理画面の Basic 認証を知っている人だけができる */
async function createOrg({ db, data, ip, operator }: Ctx): Promise<ApiResult> {
  if (!(await operator())) {
    throw new ApiError('管理画面の認証が必要です。ページを開き直してください。', { code: 'basic_auth' });
  }
  if (!(await hit(db, { key: `create:${ip}`, max: 10, windowSec: HOUR }))) throw new ApiError(TOO_MANY);
  const name = text(data.orgName, '組織名', 100);
  const master = await hashForStorage(passHash(data.masterPasswordHash));
  const orgId = crypto.randomUUID();
  const code = newOrgCode(); // 32^8 通り。万一重複した場合は一意制約でエラーになり、再実行で解決する
  await run(
    db, 'insert into organizations (org_id, name, master_pass_hash, org_code) values (?, ?, ?, ?)',
    orgId, name, master, code,
  );
  return ok('組織を作成しました', { orgId, orgCode: formatCode(code), orgName: name });
}

/** 端末の初期設定・登録フォームで組織名を確認する（認証不要） */
async function orgInfo(c: Ctx): Promise<ApiResult> {
  const org = await findOrg(c);
  return ok('OK', { orgCode: formatCode(org.org_code), orgName: org.name });
}

// ---------- 認証 ----------

interface Auth { org: Row; userId: string; userName: string; isMaster: boolean; }

const unauthorized = () =>
  new ApiError('ログインの有効期限が切れました。もう一度ログインしてください。', { code: 'unauthorized' });

/** トークン（なければ ID + パスワード）で認証する */
async function authenticate(c: Ctx): Promise<Auth> {
  const { db, data } = c;
  const token = str(data.token);
  if (!token) return authenticatePassword(c);

  const s = await first(
    db, "select * from sessions where token_hash = ? and kind in ('web', 'mobile') and expires_at > ?",
    await sha256Hex(token), isoAfter(0),
  );
  const org = s && (await first(db, 'select * from organizations where org_id = ?', s.org_id));
  if (!s || !org) throw unauthorized();
  return { org, userId: s.user_id, userName: s.user_name, isMaster: s.user_id === 'MASTER' };
}

async function authenticatePassword(c: Ctx): Promise<Auth> {
  const { db, data, ip } = c;
  const hash = passHash(data.passwordHash);
  const org = await findOrg(c);
  const userId = str(data.userId).slice(0, 64) || 'MASTER';

  const perUser: Limit = { key: `login:${org.org_id}:${userId}:${ip}`, max: 5, windowSec: 5 * MIN };
  const others: Limit[] = [
    { key: `login:${org.org_id}:ip:${ip}`, max: 30, windowSec: 10 * MIN }, // ID を変えながらの試行
    { key: `login:${org.org_id}:user:${userId}`, max: 100, windowSec: HOUR }, // IP を変えながらの試行
  ];
  for (const l of [perUser, ...others]) if (!(await hit(db, l))) throw new ApiError(TOO_MANY);

  const auth = await checkPassword(db, org, userId, hash);
  if (!auth) throw new ApiError('IDまたはパスワードが正しくありません');
  await clearLimit(db, perUser);
  for (const l of others) await refund(db, l);
  return auth;
}

async function checkPassword(db: D1Database, org: Row, userId: string, hash: string): Promise<Auth | null> {
  if (userId !== 'MASTER') {
    const u = await first(db, 'select * from users where org_id = ? and user_id = ?', org.org_id, userId);
    const r = u && (await verifyPassword(hash, u.hashed_password));
    if (u && r && r.ok) {
      if (r.legacy) {
        await run(
          db, 'update users set hashed_password = ? where org_id = ? and user_id = ? and hashed_password = ?',
          await hashForStorage(hash), org.org_id, userId, u.hashed_password,
        );
      }
      return { org, userId, userName: u.user_name, isMaster: false };
    }
  }
  // 管理者パスワードは、どの ID 欄の入力でも管理者として扱う（従来どおり）
  const m = await verifyPassword(hash, org.master_pass_hash);
  if (!m.ok) return null;
  if (m.legacy) {
    await run(
      db, 'update organizations set master_pass_hash = ? where org_id = ? and master_pass_hash = ?',
      await hashForStorage(hash), org.org_id, org.master_pass_hash,
    );
  }
  return { org, userId: 'MASTER', userName: '管理者', isMaster: true };
}

async function requireMaster(c: Ctx): Promise<Auth> {
  const auth = await authenticate(c);
  if (!auth.isMaster) throw new ApiError('管理者権限が必要です');
  return auth;
}

/** セッションを作る。既に同じトークンがあれば何もせず false */
async function createSession(db: D1Database, token: string, orgId: string, userId: string, userName: string, kind: Kind) {
  const r = await run(
    db,
    `insert into sessions (token_hash, org_id, user_id, user_name, kind, expires_at) values (?, ?, ?, ?, ?, ?)
     on conflict (token_hash) do nothing`,
    await sha256Hex(token), orgId, userId, userName, kind, isoAfter(SESSION_TTL_SEC[kind] * 1000),
  );
  return r.meta.changes > 0;
}

/** client: 'web' | 'mobile' | 'pc'。利用ログに残すのは PC の利用だけ */
async function login(c: Ctx): Promise<ApiResult> {
  const { db, data } = c;
  const kind: Kind = data.client === 'web' || data.client === 'mobile' ? data.client : 'pc';
  const { org, userId, userName, isMaster } = await authenticatePassword(c);

  const now = isoAfter(0);
  await db.batch([
    db.prepare('delete from sessions where expires_at <= ?').bind(now),
    db.prepare('delete from rate_limits where expires_at <= ?').bind(now),
  ]);
  const token = randomToken();
  await createSession(db, token, org.org_id, userId, userName, kind);
  if (kind === 'pc') await recordLog(db, org.org_id, userId, userName, 'login');

  return ok('ログインしました', {
    token, userId, userName, isMaster,
    orgId: org.org_id, orgCode: formatCode(org.org_code), orgName: org.name,
    autoLockMinutes: org.auto_lock_minutes,
  });
}

/** トークンの持ち主だけがログアウトできる。PC の場合だけ利用ログに残す（二重には残さない） */
async function logout({ db, data }: Ctx): Promise<ApiResult> {
  const token = str(data.token);
  if (!token) throw new ApiError('ログイン情報がありません');
  const h = await sha256Hex(token);
  await run(db, "delete from sessions where token_hash = ? and kind <> 'pc'", h);
  const s = await first(
    db, 'update sessions set ended_at = ? where token_hash = ? and ended_at is null returning org_id, user_id, user_name',
    isoAfter(0), h,
  );
  if (s) await recordLog(db, s.org_id, s.user_id, s.user_name, 'logout');
  return ok('ログアウトしました');
}

// ---------- スマホ承認 ----------

async function requestApproval(c: Ctx): Promise<ApiResult> {
  const { db, data, ip } = c;
  const org = await findOrg(c);
  const userId = text(data.userId, 'ユーザーID', 64);
  const deviceName = text(data.deviceName, '端末名', 64, false) || 'PC';

  const limits: Limit[] = [
    { key: `approval:${org.org_id}:${userId}:${ip}`, max: 5, windowSec: 5 * MIN },
    { key: `approval:${org.org_id}:user:${userId}`, max: 20, windowSec: 10 * MIN },
    { key: `approval:${org.org_id}:ip:${ip}`, max: 60, windowSec: 10 * MIN },
  ];
  for (const l of limits) if (!(await hit(db, l))) throw new ApiError(TOO_MANY);

  const u = await first(db, 'select user_name from users where org_id = ? and user_id = ?', org.org_id, userId);
  if (!u && userId !== 'MASTER') throw new ApiError('登録されていないユーザーIDです');
  const userName = u ? (u.user_name as string) : '管理者';

  const requestId = crypto.randomUUID();
  const matchCode = String(10 + (crypto.getRandomValues(new Uint32Array(1))[0] % 90));
  await db.batch([
    // 同じ人への依頼は最新の1件だけにする
    db.prepare("update approval_requests set status = 'expired' where org_id = ? and user_id = ? and status = 'pending'")
      .bind(org.org_id, userId),
    db.prepare(
      `insert into approval_requests (request_id, org_id, user_id, user_name, device_name, status, match_code)
       values (?, ?, ?, ?, ?, 'pending', ?)`,
    ).bind(requestId, org.org_id, userId, userName, deviceName, matchCode),
  ]);
  return ok('承認リクエストを送信しました', { requestId, userName, matchCode, expiresInSec: APPROVAL_TTL_SEC });
}

async function checkApproval(c: Ctx): Promise<ApiResult> {
  const { db, data } = c;
  const requestId = str(data.requestId);
  const org = await findOrg(c);
  const row = await first(db, 'select * from approval_requests where org_id = ? and request_id = ?', org.org_id, requestId);
  if (!row) throw new ApiError('リクエストが見つかりません', { status: 'expired' });

  // 承認は、応答から2分以内に PC が受け取ったときだけ有効
  const status: ApprovalStatus =
    row.status === 'pending' && isOlder(row.created_at) ? 'expired'
    : row.status === 'approved' && isOlder(row.responded_at) ? 'expired'
    : row.status;
  if (status !== 'approved') return ok('OK', { status, userId: row.user_id, userName: row.user_name });

  // requestId は推測できない乱数なので、そのまま PC セッションのトークンに使う。
  // 応答が届かず PC が再確認しても、セッションとログは1件だけになる。
  if (await createSession(db, requestId, org.org_id, row.user_id, row.user_name, 'pc')) {
    await recordLog(db, org.org_id, row.user_id, row.user_name, 'login(mobile)');
  }
  return ok('OK', {
    status, userId: row.user_id, userName: row.user_name, token: requestId, autoLockMinutes: org.auto_lock_minutes,
  });
}

/** PC 側で待機をやめたとき、スマホの一覧からも消す */
async function cancelApproval(c: Ctx): Promise<ApiResult> {
  const org = await findOrg(c);
  await run(
    c.db, "update approval_requests set status = 'expired' where org_id = ? and request_id = ? and status = 'pending'",
    org.org_id, str(c.data.requestId),
  );
  return ok('取り消しました');
}

async function listRequests(c: Ctx): Promise<ApiResult> {
  const { org, userId, isMaster } = await authenticate(c);
  const rows = await all(
    c.db,
    `select * from approval_requests
      where org_id = ?1 and status = 'pending' and created_at >= ?2 and (?3 or user_id = ?4)
      order by created_at desc`,
    org.org_id, isoAfter(-APPROVAL_TTL_SEC * 1000), isMaster ? 1 : 0, userId,
  );
  return ok('OK', {
    requests: rows.map((r) => ({
      requestId: r.request_id, userId: r.user_id, userName: r.user_name, deviceName: r.device_name,
      matchCode: r.match_code, status: 'pending' as ApprovalStatus, createdAt: r.created_at,
    })),
  });
}

async function respondRequest(c: Ctx): Promise<ApiResult> {
  const { org, userId, isMaster } = await authenticate(c);
  const decision = str(c.data.decision);
  if (decision !== 'approve' && decision !== 'deny') throw new ApiError('decision は approve か deny を指定してください');

  const status = decision === 'approve' ? 'approved' : 'denied';
  // 権限・期限・未処理であることを1文で確認しながら更新する
  const r = await run(
    c.db,
    `update approval_requests set status = ?1, responded_at = ?2
      where org_id = ?3 and request_id = ?4 and status = 'pending' and created_at >= ?5 and (?6 or user_id = ?7)`,
    status, isoAfter(0), org.org_id, str(c.data.requestId), isoAfter(-APPROVAL_TTL_SEC * 1000), isMaster ? 1 : 0, userId,
  );
  if (!r.meta.changes) throw new ApiError('この依頼は処理済みか、期限切れです');
  return ok(decision === 'approve' ? '承認しました' : '拒否しました', { status });
}

// ---------- ログ ----------

async function getLogs(c: Ctx): Promise<ApiResult> {
  const { org, userId, isMaster } = await authenticate(c);
  const limit = Math.min(Math.max(Math.trunc(Number(c.data.limit)) || 50, 1), 200);
  const rows = await all(
    c.db,
    `select created_at, user_id, user_name, action from logs
      where org_id = ?1 and (?2 or user_id = ?3) order by created_at desc, id desc limit ?4`,
    org.org_id, isMaster ? 1 : 0, userId, limit,
  );
  return ok('OK', {
    logs: rows.map((r) => ({ timestamp: r.created_at, userId: r.user_id, userName: r.user_name, action: r.action })),
  });
}

const recordLog = (db: D1Database, orgId: string, userId: string, userName: string, action: string) =>
  run(db, 'insert into logs (org_id, user_id, user_name, action) values (?, ?, ?, ?)', orgId, userId, userName, action);

// ---------- ユーザー管理（管理者） ----------

async function insertUser(db: D1Database, orgId: string, id: string, name: string, hash: string): Promise<boolean> {
  const r = await run(
    db,
    `insert into users (org_id, user_id, user_name, hashed_password) values (?, ?, ?, ?)
     on conflict (org_id, user_id) do nothing`,
    orgId, id, name, await hashForStorage(hash),
  );
  return r.meta.changes > 0;
}

async function listUsers(c: Ctx): Promise<ApiResult> {
  const { org } = await requireMaster(c);
  const rows = await all(
    c.db, 'select user_id, user_name, created_at from users where org_id = ? order by created_at asc', org.org_id,
  );
  return ok('OK', { users: rows.map((r) => ({ userId: r.user_id, userName: r.user_name, createdAt: r.created_at })) });
}

/** 新規登録のみ。既存のユーザーは updateUser で変更する */
async function register(c: Ctx): Promise<ApiResult> {
  const { org } = await requireMaster(c);
  const id = newUserId(c.data.newUserId);
  const name = text(c.data.newUserName, '名前', 100, false);
  if (!(await insertUser(c.db, org.org_id, id, name, passHash(c.data.newPasswordHash)))) {
    throw new ApiError(`ユーザーID「${id}」は既に登録されています。変更する場合は、一覧の「編集」を使ってください。`);
  }
  return ok('ユーザーを登録しました', { userId: id });
}

/** 名前の変更と、（指定したときだけ）パスワードの再設定 */
async function updateUser(c: Ctx): Promise<ApiResult> {
  const { org } = await requireMaster(c);
  const id = text(c.data.targetUserId, 'ユーザーID', 64);
  const name = text(c.data.newUserName, '名前', 100, false);
  const hash = c.data.newPasswordHash ? await hashForStorage(passHash(c.data.newPasswordHash)) : null;
  const r = await run(
    c.db,
    `update users set user_name = ?, hashed_password = coalesce(?, hashed_password), updated_at = ?
      where org_id = ? and user_id = ?`,
    name, hash, isoAfter(0), org.org_id, id,
  );
  if (!r.meta.changes) throw new ApiError('ユーザーが見つかりません');
  if (hash) await revokeSessions(c.db, org.org_id, id);
  return ok('ユーザーを更新しました', { userId: id });
}

async function deleteUser(c: Ctx): Promise<ApiResult> {
  const { org } = await requireMaster(c);
  const id = text(c.data.targetUserId, 'ユーザーID', 64);
  await run(c.db, 'delete from users where org_id = ? and user_id = ?', org.org_id, id);
  await revokeSessions(c.db, org.org_id, id);
  return ok('ユーザーを削除しました', { userId: id });
}

/** スマホのログインを無効にする。PC のセッションはログアウトの記録用に残す */
const revokeSessions = (db: D1Database, orgId: string, userId: string) =>
  run(db, "delete from sessions where org_id = ? and user_id = ? and kind <> 'pc'", orgId, userId);

// ---------- 組織の設定（管理者） ----------

async function getOrgSettings(c: Ctx): Promise<ApiResult> {
  const { org } = await requireMaster(c);
  return ok('OK', {
    orgCode: formatCode(org.org_code), orgName: org.name,
    registrationCode: org.registration_code ?? '', autoLockMinutes: org.auto_lock_minutes,
  });
}

async function setRegistrationCode(c: Ctx): Promise<ApiResult> {
  const { org } = await requireMaster(c);
  const code = text(c.data.registrationCode, '登録コード', 64, false);
  await run(c.db, 'update organizations set registration_code = ? where org_id = ?', code || null, org.org_id);
  return ok(code ? '登録コードを保存しました' : '登録フォームを停止しました', { registrationCode: code });
}

async function setAutoLock(c: Ctx): Promise<ApiResult> {
  const { org } = await requireMaster(c);
  const m = c.data.autoLockMinutes;
  // 1分前に予告するため、オンにする場合は2分以上
  if (typeof m !== 'number' || !Number.isInteger(m) || (m !== 0 && m < 2) || m > MAX_AUTO_LOCK_MINUTES) {
    throw new ApiError(`自動ロックは 0（オフ）または 2〜${MAX_AUTO_LOCK_MINUTES} 分で指定してください`);
  }
  await run(c.db, 'update organizations set auto_lock_minutes = ? where org_id = ?', m, org.org_id);
  return ok('自動ロックの設定を保存しました', { autoLockMinutes: m });
}

// ---------- 登録フォーム（利用者本人・認証不要） ----------

async function selfRegister(c: Ctx): Promise<ApiResult> {
  const { db, data, ip } = c;
  const org = await findOrg(c);
  const code = str(org.registration_code);
  if (!code) throw new ApiError('この組織の登録フォームは停止中です。管理者にご連絡ください。');

  const limit: Limit = { key: `register:${org.org_id}:${ip}`, max: 10, windowSec: 10 * MIN };
  if (!(await hit(db, limit))) throw new ApiError(TOO_MANY);
  if (str(data.registrationCode) !== code) throw new ApiError('登録コードが正しくありません');

  const id = newUserId(data.userId);
  const name = text(data.userName, '名前', 100, false);
  if (!(await insertUser(db, org.org_id, id, name, passHash(data.passwordHash)))) {
    throw new ApiError('そのユーザーIDは既に使われています。別のIDを入力してください。');
  }
  await refund(db, limit);
  return ok('登録が完了しました', { userId: id });
}

// ---------- ヘルス（認証不要） ----------

async function health({ db }: Ctx): Promise<ApiResult> {
  let tablesReady = false;
  try {
    await first(db, 'select org_code from organizations limit 1');
    await first(db, 'select key from rate_limits limit 1');
    tablesReady = true;
  } catch (e) {
    console.error('health:', e);
  }
  return ok('OK', { tablesReady });
}

// ---------- helpers ----------

const ok = (message: string, extra?: Record<string, unknown>): ApiResult => ({ success: true, message, ...extra });
const isOlder = (iso: string | null) => !iso || Date.now() - new Date(iso).getTime() > APPROVAL_TTL_SEC * 1000;
