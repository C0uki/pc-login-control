// =====================================================
// Cloudflare Worker（エンドポイント: POST /api）
//   /api 以外（管理画面などの静的ファイル）は Basic 認証を通ってから ASSETS が配信します。
//   ただし、利用者が開く登録フォームとその部品だけは認証なしで配信します。
//   /api も Basic 認証なし（アプリ側の認証を使う）。例外は組織の作成と運営者用の一覧で、Basic 認証が必要。
// =====================================================

import { cleanup, handle, type Env } from './handlers';
import type { RequestData } from './types';
import { same } from './security';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const PUBLIC_PATHS = new Set([
  '/register', '/register.html', '/password', '/password.html', '/styles.css',
  '/console/register.js', '/console/password.js', '/console/sha256.js',
]);
// CONSOLE_PUBLIC=1 のときだけ、Basic 認証なしで開けるようにする
const CONSOLE_PATHS = new Set(['/', '/index.html', '/console/app.js', '/console/csv.js', '/console/qr.js']);

const isPublic = (path: string, env: Env) =>
  PUBLIC_PATHS.has(path) || (env.CONSOLE_PUBLIC === '1' && CONSOLE_PATHS.has(path));

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000',
};

const CHALLENGE = { 'WWW-Authenticate': 'Basic realm="pc-login-control", charset="UTF-8"' };

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS });

// 管理画面の Basic 認証。ID・パスワードは Workers のシークレット
async function authorized(req: Request, env: Env): Promise<boolean> {
  if (!env.BASIC_USER || !env.BASIC_PASS) return false; // 未設定なら閉じる
  const m = /^Basic (.+)$/.exec(req.headers.get('Authorization') ?? '');
  if (!m) return false;
  let given: string;
  try { given = new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0))); } catch { return false; }
  return same(given, `${env.BASIC_USER}:${env.BASIC_PASS}`);
}

// ブラウザは他サイトからの送信にも Basic 認証を付けることがあるため、送信元も確かめる
async function isOperator(req: Request, env: Env): Promise<boolean> {
  const site = req.headers.get('Sec-Fetch-Site');
  return (site === null || site === 'same-origin') && authorized(req, env);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (pathname !== '/api') {
      if (!isPublic(pathname, env) && !(await authorized(req, env))) {
        return new Response('Unauthorized', { status: 401, headers: CHALLENGE });
      }
      const asset = await env.ASSETS.fetch(req); // 一致する静的ファイルがなければ ASSETS が 404 を返す
      const res = new Response(asset.body, asset);
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
      return res;
    }
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method === 'GET') {
      return json({ success: true, message: 'PC Login Control API (Cloudflare Workers + D1) is running' });
    }
    if (req.method !== 'POST') return json({ success: false, message: 'Method Not Allowed' }, 405);

    let body: unknown;
    try { body = await req.json(); } catch { body = null; }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return json({ success: false, message: 'リクエストの形式が正しくありません' }, 400);
    }
    try {
      const ip = req.headers.get('CF-Connecting-IP') ?? 'unknown';
      const result = await handle(body as RequestData, env, ip, () => isOperator(req, env));
      // 401 を返すと、ブラウザが管理画面で入力済みの認証を付けて送り直す
      if (result.code === 'basic_auth') return Response.json(result, { status: 401, headers: { ...CORS, ...CHALLENGE } });
      return json(result);
    } catch (err) {
      console.error(err); // 詳細は Workers のログだけに残す
      return json({ success: false, message: 'サーバーエラーが発生しました。時間をおいてもう一度お試しください。' });
    }
  },

  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    await cleanup(env.DB);
  },
};
