// =====================================================
// パスワード保存・トークン・試行回数制限
// =====================================================

export type Row = Record<string, any>;

export const first = (db: D1Database, sql: string, ...p: unknown[]) => db.prepare(sql).bind(...p).first<Row>();
export const all = async (db: D1Database, sql: string, ...p: unknown[]) =>
  (await db.prepare(sql).bind(...p).all<Row>()).results;
export const run = (db: D1Database, sql: string, ...p: unknown[]) => db.prepare(sql).bind(...p).run();

export const isoAfter = (ms: number) => new Date(Date.now() + ms).toISOString();

const hex = (b: ArrayBuffer | Uint8Array) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));

export const randomToken = () => hex(crypto.getRandomValues(new Uint8Array(32)));
export const sha256Hex = async (s: string) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));

/** 文字列を定数時間で比較する */
export async function same(a: string, b: string): Promise<boolean> {
  const h = (s: string) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return crypto.subtle.timingSafeEqual(await h(a), await h(b));
}

// ---------- パスワード ----------
// クライアントは SHA-256(パスワード) を送る。サーバーではさらに PBKDF2 をかけて保存する。
// 形式: pbkdf2$<回数>$<salt>$<hash>。旧形式（SHA-256 そのまま）は次回の認証成功時に置き換える。

const PBKDF2_ITERATIONS = 100_000; // Workers の上限

async function pbkdf2(input: string, salt: Uint8Array, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(input), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}

export async function hashForStorage(passwordHash: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${PBKDF2_ITERATIONS}$${hex(salt)}$${await pbkdf2(passwordHash, salt, PBKDF2_ITERATIONS)}`;
}

export async function verifyPassword(passwordHash: string, stored: string): Promise<{ ok: boolean; legacy: boolean }> {
  const [scheme, iterations, salt, hash] = stored.trim().split('$');
  if (scheme === 'pbkdf2') {
    return { ok: await same(await pbkdf2(passwordHash, unhex(salt), Number(iterations)), hash), legacy: false };
  }
  return { ok: await same(passwordHash, stored.trim().toLowerCase()), legacy: true };
}

// ---------- 試行回数制限 ----------

export interface Limit { key: string; max: number; windowSec: number; }

/** 1回分を数えて、上限以内なら true。確認の前に数えるので、同時に送っても上限を超えられない */
export async function hit(db: D1Database, { key, max, windowSec }: Limit): Promise<boolean> {
  const now = isoAfter(0);
  const row = await first(
    db,
    `insert into rate_limits (key, count, expires_at) values (?1, 1, ?2)
     on conflict (key) do update set
       count      = case when expires_at <= ?3 then 1 else count + 1 end,
       expires_at = case when expires_at <= ?3 then ?2 else expires_at end
     returning count`,
    key, isoAfter(windowSec * 1000), now,
  );
  return Number(row?.count) <= max;
}

/** 数えずに、すでに上限へ達しているかだけを見る */
export async function exceeded(db: D1Database, { key, max }: Limit): Promise<boolean> {
  const row = await first(db, 'select count from rate_limits where key = ? and expires_at > ?', key, isoAfter(0));
  return Number(row?.count ?? 0) >= max;
}

/** 成功した1回分を戻す */
export const refund = (db: D1Database, { key }: Limit) =>
  run(db, 'update rate_limits set count = max(count - 1, 0) where key = ?', key);

export const clearLimit = (db: D1Database, { key }: Limit) => run(db, 'delete from rate_limits where key = ?', key);
