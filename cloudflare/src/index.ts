// =====================================================
// Cloudflare Worker（エンドポイント: POST /api）
//   server/api/index.ts（Vercel 版）と同じ契約。/api 以外（管理画面などの静的ファイル）は
//   Basic 認証を通ってから ASSETS が配信します。/api は認証なし（アプリ側の認証を使う）。
// =====================================================

import { handle, type Env } from './handlers';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS });

// 同じ長さの SHA-256 同士を定数時間で比較する
async function same(a: string, b: string): Promise<boolean> {
  const h = async (s: string) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return crypto.subtle.timingSafeEqual(await h(a), await h(b));
}

// 管理画面（/api 以外すべて）の Basic 認証。ID・パスワードは Workers のシークレット
async function authorized(req: Request, env: Env): Promise<boolean> {
  if (!env.BASIC_USER || !env.BASIC_PASS) return false; // 未設定なら閉じる
  const m = /^Basic (.+)$/.exec(req.headers.get('Authorization') ?? '');
  if (!m) return false;
  let given: string;
  try { given = new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0))); } catch { return false; }
  return same(given, `${env.BASIC_USER}:${env.BASIC_PASS}`);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (new URL(req.url).pathname !== '/api') {
      if (!(await authorized(req, env))) {
        return new Response('Unauthorized', {
          status: 401,
          headers: { 'WWW-Authenticate': 'Basic realm="pc-login-control", charset="UTF-8"' },
        });
      }
      return env.ASSETS.fetch(req); // 一致する静的ファイルがなければ ASSETS が 404 を返す
    }
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method === 'GET') {
      return json({ success: true, message: 'PC Login Control API (Cloudflare Workers + D1) is running' });
    }
    if (req.method !== 'POST') return json({ success: false, message: 'Method Not Allowed' }, 405);

    try {
      const body = JSON.parse((await req.text()) || '{}');
      return json(await handle(body, env));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return json({ success: false, message: 'サーバーエラー: ' + message });
    }
  },
};
