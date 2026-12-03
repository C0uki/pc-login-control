// =====================================================
// Cloudflare Worker（エンドポイント: POST /api）
//   server/api/index.ts（Vercel 版）と同じ契約。静的ファイル（管理画面）は
//   wrangler.jsonc の assets が配信し、/api だけがこの Worker に来ます。
// =====================================================

import { handle, type Env } from './handlers';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    // 静的ファイルに一致しなかったパスもここに来るので、/api 以外は 404
    if (new URL(req.url).pathname !== '/api') return new Response('Not Found', { status: 404 });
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
