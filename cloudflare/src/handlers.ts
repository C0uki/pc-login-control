// =====================================================
// アクションハンドラー（Cloudflare Workers + D1）
//   POST /api { action, ... } → { success, message, ... }
//   orgId には組織コード（8文字）と従来の組織ID（UUID）のどちらも指定できます。
// =====================================================

import type { ApiResult, ApprovalStatus, RequestData } from './types';
import {
  all, clearLimit, exceeded, first, hashForStorage, hit, isoAfter, randomToken, refund, run, same, sha256Hex,
  verifyPassword, type Limit, type Row,
} from './security';

import { matchStep, newSecret } from './totp';

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  BASIC_USER?: string; // 管理画面の Basic 認証（wrangler secret）
  BASIC_PASS?: string;
  CONSOLE_PUBLIC?: string; // '1' = 管理コンソールを Basic 認証なしで公開する（組織の作成と運営者画面は対象外）
}

type Kind = 'web' | 'mobile' | 'pc';

const APPROVAL_TTL_SEC = 120;
const MIN = 60;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SESSION_TTL_SEC: Record<Kind, number> = { web: 12 * HOUR, mobile: 90 * DAY, pc: 30 * DAY };
const MAX_AUTO_LOCK_MINUTES = 240;
const MIN_RETENTION_DAYS = 30;
const MAX_RETENTION_DAYS = 3650;
const TOO_MANY = '試行回数が多すぎます。しばらく待ってからもう一度お試しください。';

// 利用者にそのまま見せてよい失敗
class ApiError extends Error {
  constructor(message: string, readonly extra?: Partial<ApiResult>) { super(message); }
}

const ACTIONS: Record<string, (c: Ctx) => Promise<ApiResult>> = {
  health, createOrg, orgInfo, login, logout,
  requestApproval, checkApproval, cancelApproval, listRequests, respondRequest,
  getLogs, listUsers, register, updateUser, deleteUser,
  getOrg: getOrgSettings, setRegistrationCode, setAutoLock, setLogRetention, selfRegister,
  changePassword, issueRecoveryCode, resetMaster, deleteOrg, getAudit, listOrgs, setUserLimit,
  issueEmergencyCode, disableEmergencyCode, reportEmergency,
  startTotp, enableTotp, disableTotp, resetUserTotp,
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
const randomCode = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => CODE_CHARS[b & 31]).join('');
const newOrgCode = () => randomCode(8);
const normalizeCode = (v: unknown) => str(v).normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** 復旧コード（32^20 通り）。DB には SHA-256 だけを保存する */
async function newRecoveryCode() {
  const raw = randomCode(20);
  return { code: raw.match(/.{4}/g)!.join('-'), hash: await sha256Hex(raw) };
}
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
        normalizeCode(id),
      );
  if (!org) {
    await hit(db, limit);
    throw new ApiError('組織が見つかりません。組織コードを確認してください。');
  }
  return org;
}

async function requireOperator({ operator }: Ctx): Promise<void> {
  if (!(await operator())) {
    throw new ApiError('管理画面の認証が必要です。ページを開き直してください。', { code: 'basic_auth' });
  }
}

/** 運営者用: 全組織の概要。利用者の個人情報は返さない */
async function listOrgs(c: Ctx): Promise<ApiResult> {
  await requireOperator(c);
  const rows = await all(
    c.db,
    `select o.name, o.org_code, o.created_at, o.user_limit,
            (select count(*) from users u where u.org_id = o.org_id) as users,
            (select max(l.created_at) from logs l where l.org_id = o.org_id) as last_used
       from organizations o order by o.created_at desc limit 1000`,
  );
  return ok('OK', {
    orgs: rows.map((r) => ({
      orgName: r.name, orgCode: formatCode(r.org_code), createdAt: r.created_at, users: r.users, userLimit: r.user_limit,
      lastUsedAt: r.last_used,
    })),
  });
}

/** 運営者用: 契約人数の上限（null = 上限なし）。すでに超えている場合も、登録済みのユーザーは使い続けられる */
async function setUserLimit(c: Ctx): Promise<ApiResult> {
  await requireOperator(c);
  const org = await findOrg(c);
  const n = c.data.userLimit;
  if (n !== null && (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 1_000_000)) {
    throw new ApiError('人数は0以上の整数で指定してください');
  }
  await run(c.db, 'update organizations set user_limit = ? where org_id = ?', n, org.org_id);
  await audit(c.db, { org, userId: 'OPERATOR', userName: '運営者' }, 'user_limit', n === null ? '上限なし' : `${n}人`);
  return ok('人数の上限を保存しました', { userLimit: n });
}

/** 組織の作成は、管理画面の Basic 認証を知っている人だけができる */
async function createOrg(c: Ctx): Promise<ApiResult> {
  const { db, data, ip } = c;
  await requireOperator(c);
  if (!(await hit(db, { key: `create:${ip}`, max: 10, windowSec: HOUR }))) throw new ApiError(TOO_MANY);
  const name = text(data.orgName, '組織名', 100);
  const master = await hashForStorage(passHash(data.masterPasswordHash));
  const orgId = crypto.randomUUID();
  const code = newOrgCode(); // 32^8 通り。万一重複した場合は一意制約でエラーになり、再実行で解決する
  const recovery = await newRecoveryCode();
  await run(
    db, 'insert into organizations (org_id, name, master_pass_hash, org_code, recovery_hash) values (?, ?, ?, ?, ?)',
    orgId, name, master, code, recovery.hash,
  );
  return ok('組織を作成しました', { orgId, orgCode: formatCode(code), orgName: name, recoveryCode: recovery.code });
}

/** 端末の初期設定・登録フォームで組織名を確認する（認証不要）。
 *  emergencyHash は 32^16 通りのコードの SHA-256 なので、公開しても元のコードは割り出せない */
async function orgInfo(c: Ctx): Promise<ApiResult> {
  const org = await findOrg(c);
  return ok('OK', { orgCode: formatCode(org.org_code), orgName: org.name, emergencyHash: org.emergency_hash ?? null });
}

// ---------- 認証 ----------

/** isMaster = 組織の管理者パスワードの持ち主。isAdmin = それに加えて、管理者に指定されたユーザー */
interface Auth { org: Row; userId: string; userName: string; isMaster: boolean; isAdmin: boolean; }

const unauthorized = () =>
  new ApiError('ログインの有効期限が切れました。もう一度ログインしてください。', { code: 'unauthorized' });

const masterAuth = (org: Row): Auth => ({ org, userId: 'MASTER', userName: '管理者', isMaster: true, isAdmin: true });
const userAuth = (org: Row, u: Row): Auth =>
  ({ org, userId: u.user_id, userName: u.user_name, isMaster: false, isAdmin: u.role === 'admin' });

/** トークン（なければ ID + パスワード）で認証する */
async function authenticate(c: Ctx): Promise<Auth> {
  const { db, data } = c;
  const token = str(data.token);
  if (!token) return authenticatePassword(c);

  return authenticateToken(db, token);
}

async function authenticateToken(db: D1Database, token: string): Promise<Auth> {
  const s = await first(
    db, "select * from sessions where token_hash = ? and kind in ('web', 'mobile') and expires_at > ?",
    await sha256Hex(token), isoAfter(0),
  );
  const org = s && (await first(db, 'select * from organizations where org_id = ?', s.org_id));
  if (!s || !org) throw unauthorized();
  if (s.user_id === 'MASTER') return masterAuth(org);
  // 権限の変更や削除をすぐ反映するため、毎回ユーザーを確認する
  const u = await first(db, 'select * from users where org_id = ? and user_id = ?', s.org_id, s.user_id);
  if (!u) throw unauthorized();
  return userAuth(org, u);
}

/** 2段階認証を設定した人は、コードも確かめる。PC のロック解除（API を使えない）だけは対象外 */
async function authenticatePassword(c: Ctx, skipTotp = false): Promise<Auth> {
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
  if (!skipTotp) await checkTotp(c, auth); // 失敗は試行回数に数えたままにする
  await clearLimit(db, perUser);
  for (const l of others) await refund(db, l);
  return auth;
}

const totpLimit = ({ org, userId }: Auth): Limit =>
  ({ key: `totp:${org.org_id}:${userId}`, max: 10, windowSec: 10 * MIN });

async function checkTotp({ db, data }: Ctx, auth: Auth): Promise<void> {
  const t = await first(
    db, 'select * from totp where org_id = ? and user_id = ? and enabled = 1', auth.org.org_id, auth.userId,
  );
  if (!t) return;
  // ログイン中の本人なら、ログイン時に確認済み
  const token = str(data.token);
  if (token) {
    const current = await authenticateToken(db, token);
    if (current.org.org_id === auth.org.org_id && current.userId === auth.userId) return;
  }
  const code = str(data.totp).normalize('NFKC').replace(/\s/g, '');
  if (!code) throw new ApiError('認証アプリに表示された6桁のコードを入力してください', { code: 'totp_required' });
  // パスワードの試行回数とは別に数える（PC のロック解除に成功すると、そちらは0に戻るため）
  const limit = totpLimit(auth);
  if (!(await hit(db, limit))) throw new ApiError(TOO_MANY);
  if (!(await useTotp(db, t, code))) throw new ApiError('認証コードが正しくありません', { code: 'totp_required' });
  await clearLimit(db, limit);
}

/** コードを1回だけ使えるように、使った時間枠を記録する */
async function useTotp(db: D1Database, t: Row, code: string): Promise<boolean> {
  const step = await matchStep(t.secret, code);
  if (step === null) return false;
  const r = await run(
    db, 'update totp set last_step = ?1, enabled = 1 where org_id = ?2 and user_id = ?3 and secret = ?4 and last_step < ?1',
    step, t.org_id, t.user_id, t.secret,
  );
  return r.meta.changes > 0;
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
      return userAuth(org, u);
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
  return masterAuth(org);
}

async function requireAdmin(c: Ctx): Promise<Auth> {
  const auth = await authenticate(c);
  if (!auth.isAdmin) throw new ApiError('管理者権限が必要です');
  return auth;
}

async function requireMaster(c: Ctx): Promise<Auth> {
  const auth = await authenticate(c);
  if (!auth.isMaster) throw new ApiError('この操作は、組織の管理者パスワードでログインした場合だけできます');
  return auth;
}

/** 重要な操作の前に、ログイン中でも管理者パスワードをもう一度確かめる */
async function confirmMaster(c: Ctx): Promise<Auth> {
  const auth = await authenticatePassword(c);
  if (!auth.isMaster) throw new ApiError('管理者パスワードが正しくありません');
  return auth;
}

/** 管理操作の履歴を残す */
const audit = (db: D1Database, a: Pick<Auth, 'org' | 'userId' | 'userName'>, action: string, target = '') =>
  run(
    db, 'insert into audit_logs (org_id, actor_id, actor_name, action, target) values (?, ?, ?, ?, ?)',
    a.org.org_id, a.userId, a.userName, action, target,
  );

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
  const auth = await authenticatePassword(c, kind === 'pc');
  const { org, userId, userName, isMaster, isAdmin } = auth;
  if (kind === 'web' && !isAdmin) throw new ApiError('このユーザーには管理者権限がありません');

  const now = isoAfter(0);
  await db.batch([
    db.prepare('delete from sessions where expires_at <= ?').bind(now),
    db.prepare('delete from rate_limits where expires_at <= ?').bind(now),
  ]);
  const token = randomToken();
  await createSession(db, token, org.org_id, userId, userName, kind);
  if (kind === 'pc') await recordLog(db, org.org_id, userId, userName, 'login');
  if (kind === 'web') await audit(db, auth, 'web_login');

  return ok('ログインしました', {
    token, userId, userName, isMaster, isAdmin,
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
  const { org, userId, isAdmin } = await authenticate(c);
  const rows = await all(
    c.db,
    `select * from approval_requests
      where org_id = ?1 and status = 'pending' and created_at >= ?2 and (?3 or user_id = ?4)
      order by created_at desc`,
    org.org_id, isoAfter(-APPROVAL_TTL_SEC * 1000), isAdmin ? 1 : 0, userId,
  );
  return ok('OK', {
    requests: rows.map((r) => ({
      requestId: r.request_id, userId: r.user_id, userName: r.user_name, deviceName: r.device_name,
      matchCode: r.match_code, status: 'pending' as ApprovalStatus, createdAt: r.created_at,
    })),
  });
}

async function respondRequest(c: Ctx): Promise<ApiResult> {
  const auth = await authenticate(c);
  const { org, userId, isAdmin } = auth;
  const decision = str(c.data.decision);
  if (decision !== 'approve' && decision !== 'deny') throw new ApiError('decision は approve か deny を指定してください');

  const status = decision === 'approve' ? 'approved' : 'denied';
  // 権限・期限・未処理であることを1文で確認しながら更新する
  const r = await first(
    c.db,
    `update approval_requests set status = ?1, responded_at = ?2
      where org_id = ?3 and request_id = ?4 and status = 'pending' and created_at >= ?5 and (?6 or user_id = ?7)
      returning user_id`,
    status, isoAfter(0), org.org_id, str(c.data.requestId), isoAfter(-APPROVAL_TTL_SEC * 1000), isAdmin ? 1 : 0, userId,
  );
  if (!r) throw new ApiError('この依頼は処理済みか、期限切れです');
  await audit(c.db, auth, decision, r.user_id);
  return ok(decision === 'approve' ? '承認しました' : '拒否しました', { status });
}

// ---------- ログ ----------

/** 期間（ISO 8601）と続きの位置（before = 最後に受け取った id）で絞り込む */
function logRange(data: RequestData) {
  const time = (v: unknown, label: string) => {
    const t = str(v);
    if (!t) return null;
    const d = new Date(t);
    if (isNaN(d.getTime())) throw new ApiError(`${label}の日付が正しくありません`);
    return d.toISOString();
  };
  return {
    limit: Math.min(Math.max(Math.trunc(Number(data.limit)) || 50, 1), 1000),
    before: Math.trunc(Number(data.before)) || Number.MAX_SAFE_INTEGER,
    from: time(data.from, '開始日') ?? '', to: time(data.to, '終了日') ?? '9999',
  };
}

async function getLogs(c: Ctx): Promise<ApiResult> {
  const { org, userId, isAdmin } = await authenticate(c);
  const { limit, before, from, to } = logRange(c.data);
  const rows = await all(
    c.db,
    `select id, created_at, user_id, user_name, action from logs
      where org_id = ?1 and id < ?2 and created_at >= ?3 and created_at < ?4 and (?5 = '' or user_id = ?5)
      order by id desc limit ?6`,
    org.org_id, before, from, to, isAdmin ? str(c.data.filterUserId) : userId, limit,
  );
  return ok('OK', {
    logs: rows.map((r) => ({ id: r.id, timestamp: r.created_at, userId: r.user_id, userName: r.user_name, action: r.action })),
  });
}

async function getAudit(c: Ctx): Promise<ApiResult> {
  const { org } = await requireAdmin(c);
  const { limit, before, from, to } = logRange(c.data);
  const rows = await all(
    c.db,
    `select * from audit_logs
      where org_id = ?1 and id < ?2 and created_at >= ?3 and created_at < ?4 order by id desc limit ?5`,
    org.org_id, before, from, to, limit,
  );
  return ok('OK', {
    logs: rows.map((r) => ({
      id: r.id, timestamp: r.created_at, userId: r.actor_id, userName: r.actor_name, action: r.action, target: r.target,
    })),
  });
}

const recordLog = (db: D1Database, orgId: string, userId: string, userName: string, action: string) =>
  run(db, 'insert into logs (org_id, user_id, user_name, action) values (?, ?, ?, ?)', orgId, userId, userName, action);

// ---------- ユーザー管理（管理者） ----------

/** 登録できたら true、同じ ID があれば false。契約人数の上限は、同時に登録しても超えない */
async function insertUser(db: D1Database, orgId: string, id: string, name: string, hash: string): Promise<boolean> {
  const r = await run(
    db,
    `insert into users (org_id, user_id, user_name, hashed_password)
     select ?1, ?2, ?3, ?4 from organizations o
      where o.org_id = ?1 and (o.user_limit is null or (select count(*) from users where org_id = ?1) < o.user_limit)
     on conflict (org_id, user_id) do nothing`,
    orgId, id, name, await hashForStorage(hash),
  );
  if (r.meta.changes > 0) return true;
  if (await first(db, 'select 1 from users where org_id = ? and user_id = ?', orgId, id)) return false;
  throw new ApiError('契約人数の上限に達しているため、登録できません。システム提供者にご連絡ください。', { code: 'user_limit' });
}

async function listUsers(c: Ctx): Promise<ApiResult> {
  const { org } = await requireAdmin(c);
  const rows = await all(
    c.db,
    `select u.user_id, u.user_name, u.role, u.created_at, coalesce(t.enabled, 0) as totp
       from users u left join totp t on t.org_id = u.org_id and t.user_id = u.user_id
      where u.org_id = ? order by u.created_at asc, u.user_id asc`,
    org.org_id,
  );
  return ok('OK', {
    users: rows.map((r) => ({ userId: r.user_id, userName: r.user_name, isAdmin: r.role === 'admin', hasTotp: r.totp === 1, createdAt: r.created_at })),
  });
}

/** 新規登録のみ。既存のユーザーは updateUser で変更する */
async function register(c: Ctx): Promise<ApiResult> {
  const auth = await requireAdmin(c);
  const id = newUserId(c.data.newUserId);
  const name = text(c.data.newUserName, '名前', 100, false);
  if (!(await insertUser(c.db, auth.org.org_id, id, name, passHash(c.data.newPasswordHash)))) {
    throw new ApiError(
      `ユーザーID「${id}」は既に登録されています。変更する場合は、一覧の「編集」を使ってください。`, { code: 'duplicate' },
    );
  }
  await audit(c.db, auth, 'user_add', id);
  return ok('ユーザーを登録しました', { userId: id });
}

const NOT_EDITABLE = 'ユーザーが見つからないか、変更する権限がありません（管理者の変更は、組織の管理者パスワードでログインした場合だけできます）';

/** 名前の変更と、（指定したときだけ）パスワードの再設定・管理者の指定 */
async function updateUser(c: Ctx): Promise<ApiResult> {
  const auth = await requireAdmin(c);
  const { org, isMaster } = auth;
  const id = text(c.data.targetUserId, 'ユーザーID', 64);
  const name = text(c.data.newUserName, '名前', 100, false);
  const role = typeof c.data.isAdmin === 'boolean' ? (c.data.isAdmin ? 'admin' : 'member') : null;
  if (role && !isMaster) throw new ApiError(NOT_EDITABLE);
  const before = await first(c.db, 'select role from users where org_id = ? and user_id = ?', org.org_id, id);
  const hash = c.data.newPasswordHash ? await hashForStorage(passHash(c.data.newPasswordHash)) : null;
  const r = await run(
    c.db,
    `update users set user_name = ?1, hashed_password = coalesce(?2, hashed_password), role = coalesce(?3, role), updated_at = ?4
      where org_id = ?5 and user_id = ?6 and (?7 or role <> 'admin')`,
    name, hash, role, isoAfter(0), org.org_id, id, isMaster ? 1 : 0,
  );
  if (!r.meta.changes) throw new ApiError(NOT_EDITABLE);
  if (hash) await revokeSessions(c.db, org.org_id, id);
  await audit(c.db, auth, hash ? 'user_password_reset' : 'user_edit', id);
  if (role && before && role !== before.role) await audit(c.db, auth, role === 'admin' ? 'admin_grant' : 'admin_revoke', id);
  return ok('ユーザーを更新しました', { userId: id });
}

async function deleteUser(c: Ctx): Promise<ApiResult> {
  const auth = await requireAdmin(c);
  const { org, isMaster } = auth;
  const id = text(c.data.targetUserId, 'ユーザーID', 64);
  const r = await run(
    c.db, "delete from users where org_id = ?1 and user_id = ?2 and (?3 or role <> 'admin')", org.org_id, id, isMaster ? 1 : 0,
  );
  if (!r.meta.changes) throw new ApiError(NOT_EDITABLE);
  await revokeSessions(c.db, org.org_id, id);
  await removeTotp(c.db, org.org_id, id);
  await audit(c.db, auth, 'user_delete', id);
  return ok('ユーザーを削除しました', { userId: id });
}

const removeTotp = (db: D1Database, orgId: string, userId: string) =>
  run(db, 'delete from totp where org_id = ? and user_id = ?', orgId, userId);

/** スマホのログインを無効にする。PC のセッションはログアウトの記録用に残す */
const revokeSessions = (db: D1Database, orgId: string, userId: string) =>
  run(db, "delete from sessions where org_id = ? and user_id = ? and kind <> 'pc'", orgId, userId);

// ---------- 組織の設定（管理者） ----------

async function getOrgSettings(c: Ctx): Promise<ApiResult> {
  const { org, isMaster, userId, userName } = await requireAdmin(c);
  const t = await first(c.db, 'select enabled from totp where org_id = ? and user_id = ?', org.org_id, userId);
  return ok('OK', {
    orgCode: formatCode(org.org_code), orgName: org.name,
    registrationCode: org.registration_code ?? '', autoLockMinutes: org.auto_lock_minutes,
    logRetentionDays: org.log_retention_days, hasRecoveryCode: Boolean(org.recovery_hash),
    hasEmergencyCode: Boolean(org.emergency_hash), emergencyUsedAt: org.emergency_used_at ?? null,
    isMaster, userId, userName, hasTotp: t?.enabled === 1, userLimit: org.user_limit,
  });
}

async function setRegistrationCode(c: Ctx): Promise<ApiResult> {
  const auth = await requireAdmin(c);
  const code = text(c.data.registrationCode, '登録コード', 64, false);
  await run(c.db, 'update organizations set registration_code = ? where org_id = ?', code || null, auth.org.org_id);
  await audit(c.db, auth, code ? 'form_open' : 'form_close');
  return ok(code ? '登録コードを保存しました' : '登録フォームを停止しました', { registrationCode: code });
}

async function setAutoLock(c: Ctx): Promise<ApiResult> {
  const auth = await requireAdmin(c);
  const m = c.data.autoLockMinutes;
  // 1分前に予告するため、オンにする場合は2分以上
  if (typeof m !== 'number' || !Number.isInteger(m) || (m !== 0 && m < 2) || m > MAX_AUTO_LOCK_MINUTES) {
    throw new ApiError(`自動ロックは 0（オフ）または 2〜${MAX_AUTO_LOCK_MINUTES} 分で指定してください`);
  }
  await run(c.db, 'update organizations set auto_lock_minutes = ? where org_id = ?', m, auth.org.org_id);
  await audit(c.db, auth, 'auto_lock', m ? `${m}分` : 'オフ');
  return ok('自動ロックの設定を保存しました', { autoLockMinutes: m });
}

/** 期間を過ぎた利用ログと操作履歴は、毎日の後片付け（cleanup）で削除する */
async function setLogRetention(c: Ctx): Promise<ApiResult> {
  const auth = await requireMaster(c);
  const d = c.data.logRetentionDays;
  if (typeof d !== 'number' || !Number.isInteger(d) || (d !== 0 && d < MIN_RETENTION_DAYS) || d > MAX_RETENTION_DAYS) {
    throw new ApiError(`保存期間は 0（無期限）または ${MIN_RETENTION_DAYS}〜${MAX_RETENTION_DAYS} 日で指定してください`);
  }
  await run(c.db, 'update organizations set log_retention_days = ? where org_id = ?', d, auth.org.org_id);
  await audit(c.db, auth, 'log_retention', d ? `${d}日` : '無期限');
  return ok('ログの保存期間を保存しました', { logRetentionDays: d });
}

/** 組織と、ユーザー・ログなどすべてのデータを削除する。元に戻せない */
async function deleteOrg(c: Ctx): Promise<ApiResult> {
  const { org } = await confirmMaster(c);
  if (str(c.data.confirmName) !== org.name) throw new ApiError('組織名が一致しません');
  const tables = ['emergency_codes', 'totp', 'sessions', 'approval_requests', 'logs', 'audit_logs', 'users', 'organizations'];
  await c.db.batch(tables.map((t) => c.db.prepare(`delete from ${t} where org_id = ?`).bind(org.org_id)));
  return ok('組織を削除しました');
}

// ---------- パスワードの変更と復旧 ----------

/** 本人（または組織の管理者）が、今のパスワードを確かめて変更する */
async function changePassword(c: Ctx): Promise<ApiResult> {
  const wanted = text(c.data.userId, 'ユーザーID', 64);
  const newHash = passHash(c.data.newPasswordHash);
  const auth = await authenticatePassword(c);
  // 管理者パスワードは、どの ID でも通る。別人のつもりで管理者パスワードを変えないようにする
  if (auth.isMaster !== (wanted === 'MASTER')) throw new ApiError('IDまたはパスワードが正しくありません');
  const { org, userId } = auth;
  const stored = await hashForStorage(newHash);
  if (auth.isMaster) await run(c.db, 'update organizations set master_pass_hash = ? where org_id = ?', stored, org.org_id);
  else {
    await run(
      c.db, 'update users set hashed_password = ?, updated_at = ? where org_id = ? and user_id = ?',
      stored, isoAfter(0), org.org_id, userId,
    );
  }
  await revokeSessions(c.db, org.org_id, userId);
  await audit(c.db, auth, 'password_change');
  return ok('パスワードを変更しました');
}

/** 復旧コードを作り直す。前のコードは使えなくなる */
async function issueRecoveryCode(c: Ctx): Promise<ApiResult> {
  const auth = await confirmMaster(c);
  const recovery = await newRecoveryCode();
  await run(c.db, 'update organizations set recovery_hash = ? where org_id = ?', recovery.hash, auth.org.org_id);
  await audit(c.db, auth, 'recovery_issue');
  return ok('復旧コードを発行しました', { recoveryCode: recovery.code });
}

/** 管理者パスワードや認証アプリをなくしたとき。コードは1回だけ使え、新しいコードに置き換わる */
async function resetMaster(c: Ctx): Promise<ApiResult> {
  const org = await findOrg(c);
  const limit: Limit = { key: `recover:${org.org_id}:${c.ip}`, max: 5, windowSec: 15 * MIN };
  if (!(await hit(c.db, limit))) throw new ApiError(TOO_MANY);
  const newHash = passHash(c.data.newPasswordHash);
  const given = await sha256Hex(normalizeCode(c.data.recoveryCode));
  if (!org.recovery_hash || !(await same(given, org.recovery_hash))) throw new ApiError('復旧コードが正しくありません');
  const recovery = await newRecoveryCode();
  const r = await run(
    c.db, 'update organizations set master_pass_hash = ?, recovery_hash = ? where org_id = ? and recovery_hash = ?',
    await hashForStorage(newHash), recovery.hash, org.org_id, given,
  );
  if (!r.meta.changes) throw new ApiError('復旧コードが正しくありません');
  await revokeSessions(c.db, org.org_id, 'MASTER');
  await removeTotp(c.db, org.org_id, 'MASTER');
  await audit(c.db, { org, userId: 'MASTER', userName: '管理者' }, 'master_recover');
  return ok('管理者パスワードを再設定しました', { recoveryCode: recovery.code });
}

// ---------- 緊急解除コード（PC がインターネットにつながらないとき） ----------

/** 発行し直すと、前のコードは使えなくなる（PC には、次にサーバーへつながったときに伝わる） */
async function issueEmergencyCode(c: Ctx): Promise<ApiResult> {
  const auth = await confirmMaster(c);
  const raw = randomCode(16);
  await c.db.batch([
    c.db.prepare('insert into emergency_codes (report_hash, org_id) values (?, ?)')
      .bind(await sha256Hex(await sha256Hex(`report:${raw}`)), auth.org.org_id),
    c.db.prepare('update organizations set emergency_hash = ?, emergency_used_at = null where org_id = ?')
      .bind(await sha256Hex(raw), auth.org.org_id),
  ]);
  await audit(c.db, auth, 'emergency_issue');
  return ok('緊急解除コードを発行しました', { emergencyCode: raw.match(/.{4}/g)!.join('-') });
}

async function disableEmergencyCode(c: Ctx): Promise<ApiResult> {
  const auth = await requireMaster(c);
  await run(c.db, 'update organizations set emergency_hash = null, emergency_used_at = null where org_id = ?', auth.org.org_id);
  await audit(c.db, auth, 'emergency_off');
  return ok('緊急解除コードを無効にしました');
}

/** PC がつながったあとに、緊急解除で使った記録を送る。同じ記録が2回届いても、1件だけ残す */
async function reportEmergency(c: Ctx): Promise<ApiResult> {
  const { db, data, ip } = c;
  const org = await findOrg(c);
  const limit: Limit = { key: `emergency:${org.org_id}:${ip}`, max: 200, windowSec: HOUR };
  if (!(await hit(db, limit))) throw new ApiError(TOO_MANY);
  const code = await first(
    db, 'select 1 from emergency_codes where org_id = ? and report_hash = ?', org.org_id, await sha256Hex(str(data.reportToken)),
  );
  const id = str(data.reportId);
  if (!code || !/^[0-9a-f]{64}$/.test(id)) throw new ApiError('記録が正しくありません', { code: 'invalid' });

  // PC の時計が進んでいるときは、届いた時刻までにする
  const time = (v: unknown, min: number) =>
    Math.max(min, Math.min(typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : Date.now(), Date.now()));
  const start = time(data.startedAt, 0);
  const device = text(data.deviceName, '端末名', 64, false) || 'PC';
  const name = `緊急解除（${device}）`;
  if (!(await createSession(db, id, org.org_id, 'EMERGENCY', name, 'pc'))) return ok('記録済みです');
  const insert = (action: string, at: number) =>
    db.prepare('insert into logs (org_id, user_id, user_name, action, created_at) values (?, ?, ?, ?, ?)')
      .bind(org.org_id, 'EMERGENCY', name, action, new Date(at).toISOString());
  const rows = [insert('login(emergency)', start)];
  if (data.endedAt) rows.push(insert('logout', time(data.endedAt, start)));
  rows.push(
    db.prepare('update sessions set ended_at = ? where token_hash = ?').bind(isoAfter(0), await sha256Hex(id)),
    // 発行し直す前の使用は、今のコードが使われた印にしない
    db.prepare(
      `update organizations set emergency_used_at = ?1 where org_id = ?2 and emergency_hash is not null
         and ?3 = (select report_hash from emergency_codes where org_id = ?2 order by created_at desc, rowid desc limit 1)`,
    ).bind(new Date(start).toISOString(), org.org_id, await sha256Hex(str(data.reportToken))),
  );
  try {
    await db.batch(rows);
  } catch (e) {
    await run(db, 'delete from sessions where token_hash = ?', await sha256Hex(id)); // 送り直せるようにする
    throw e;
  }
  return ok('記録しました');
}

// ---------- 2段階認証（管理者） ----------

/** ログイン中の本人が、パスワードをもう一度入力したか */
async function confirmSelf(c: Ctx): Promise<Auth> {
  const current = await requireAdmin(c);
  if (!str(c.data.token)) throw unauthorized();
  const data = { ...c.data, orgId: current.org.org_id, userId: current.userId };
  const auth = await authenticatePassword({ ...c, data });
  if (auth.userId !== current.userId) throw new ApiError('パスワードが正しくありません');
  return auth;
}

/** 秘密鍵を作る。enableTotp でコードを確かめるまでは有効にならない */
async function startTotp(c: Ctx): Promise<ApiResult> {
  const { org, userId } = await confirmSelf(c);
  const secret = newSecret();
  const r = await run(
    c.db,
    `insert into totp (org_id, user_id, secret) values (?, ?, ?)
     on conflict (org_id, user_id) do update set secret = excluded.secret, last_step = 0 where enabled = 0`,
    org.org_id, userId, secret,
  );
  if (!r.meta.changes) throw new ApiError('2段階認証は設定済みです');
  const label = /^[\w.-]{1,30}$/.test(userId) ? ` ${userId}` : '';
  return ok('OK', {
    secret, uri: `otpauth://totp/PCLoginControl:${formatCode(org.org_code)}${encodeURIComponent(label)}?secret=${secret}&issuer=PCLoginControl`,
  });
}

async function enableTotp(c: Ctx): Promise<ApiResult> {
  const auth = await requireAdmin(c);
  const { org, userId } = auth;
  if (!(await hit(c.db, totpLimit(auth)))) throw new ApiError(TOO_MANY);
  const t = await first(c.db, 'select * from totp where org_id = ? and user_id = ? and enabled = 0', org.org_id, userId);
  if (!t) throw new ApiError('最初から設定し直してください');
  if (!(await useTotp(c.db, t, str(c.data.totp).normalize('NFKC').replace(/\s/g, '')))) {
    throw new ApiError('認証コードが正しくありません。端末の時計が合っているかも確認してください。');
  }
  // パスワードだけでログインした、ほかの端末を締め出す
  await run(
    c.db, "delete from sessions where org_id = ? and user_id = ? and kind <> 'pc' and token_hash <> ?",
    org.org_id, userId, await sha256Hex(str(c.data.token)),
  );
  await audit(c.db, auth, 'totp_on');
  return ok('2段階認証を設定しました');
}

async function disableTotp(c: Ctx): Promise<ApiResult> {
  const auth = await confirmSelf(c);
  await removeTotp(c.db, auth.org.org_id, auth.userId);
  await audit(c.db, auth, 'totp_off');
  return ok('2段階認証を解除しました');
}

/** 管理者に指定したユーザーが認証アプリをなくしたとき、組織の管理者が解除する */
async function resetUserTotp(c: Ctx): Promise<ApiResult> {
  const auth = await requireMaster(c);
  const id = text(c.data.targetUserId, 'ユーザーID', 64);
  if (id === 'MASTER') throw new ApiError('自分の2段階認証は「設定」から解除してください');
  await removeTotp(c.db, auth.org.org_id, id);
  await revokeSessions(c.db, auth.org.org_id, id);
  await audit(c.db, auth, 'totp_reset', id);
  return ok('2段階認証を解除しました');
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
  await audit(db, { org, userId: id, userName: name }, 'self_register', id);
  return ok('登録が完了しました', { userId: id });
}

// ---------- ヘルス（認証不要） ----------

async function health({ db }: Ctx): Promise<ApiResult> {
  let tablesReady = false;
  try {
    await first(db, 'select org_code from organizations limit 1');
    await first(db, 'select secret from totp limit 1');
    await first(db, 'select report_hash from emergency_codes limit 1');
    tablesReady = true;
  } catch (e) {
    console.error('health:', e);
  }
  return ok('OK', { tablesReady });
}

// ---------- 毎日の後片付け（Cron） ----------

export async function cleanup(db: D1Database): Promise<void> {
  const now = isoAfter(0);
  const expired = (t: string) => db.prepare(
    `delete from ${t} where created_at < (
       select strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || o.log_retention_days || ' days')
         from organizations o where o.org_id = ${t}.org_id and o.log_retention_days > 0)`,
  );
  await db.batch([
    db.prepare('delete from sessions where expires_at <= ?').bind(now),
    db.prepare('delete from rate_limits where expires_at <= ?').bind(now),
    db.prepare('delete from approval_requests where created_at < ?').bind(isoAfter(-30 * DAY * 1000)),
    expired('logs'), expired('audit_logs'),
  ]);
}

// ---------- helpers ----------

const ok = (message: string, extra?: Record<string, unknown>): ApiResult => ({ success: true, message, ...extra });
const isOlder = (iso: string | null) => !iso || Date.now() - new Date(iso).getTime() > APPROVAL_TTL_SEC * 1000;
