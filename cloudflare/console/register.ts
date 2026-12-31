/*
 * 利用者向けの登録フォーム（/register?org=<組織コード>）
 *   public/console/register.js は本ファイルから `npm run build:console` で生成します。
 */
(() => {
  interface Result { success: boolean; message: string; orgName?: string; userId?: string; }

  const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
  const val = (id: string): string => $<HTMLInputElement>(id).value;
  const show = (id: string, visible: boolean): void => { $(id).classList.toggle('hidden', !visible); };
  const fail = (m: string): void => { $('msg').textContent = m; show('msg', Boolean(m)); };
  const orgId = (new URLSearchParams(location.search).get('org') || '').trim();

  async function api(body: Record<string, unknown>): Promise<Result> {
    try {
      const res = await fetch('/api', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId, ...body }),
      });
      return await res.json() as Result;
    } catch {
      return { success: false, message: 'サーバーに接続できません。ネットワークを確認してください。' };
    }
  }

  async function submit(e: Event): Promise<void> {
    e.preventDefault();
    const btn = $<HTMLButtonElement>('submitBtn');
    if (btn.disabled) return;
    if (!val('code').trim()) { fail('登録コードを入力してください。'); return; }
    if (!val('userId').trim()) { fail('ユーザーIDを入力してください。'); return; }
    if (val('pw').length < 8) { fail('パスワードは8文字以上にしてください。'); return; }
    if (val('pw') !== val('pw2')) { fail('確認用のパスワードが一致しません。'); return; }
    fail('');
    btn.disabled = true;
    const r = await api({
      action: 'selfRegister', registrationCode: val('code'), userId: val('userId'),
      userName: val('userName'), passwordHash: sha256(val('pw')),
    });
    btn.disabled = false;
    if (!r.success) { fail(r.message); return; }
    $('doneId').textContent = r.userId || val('userId').trim();
    show('form', false); show('done', true);
  }

  async function init(): Promise<void> {
    $('form').addEventListener('submit', (e) => void submit(e));
    const r = orgId ? await api({ action: 'orgInfo' })
      : { success: false, message: 'URLが正しくありません。管理者から受け取ったリンクを開き直してください。' } as Result;
    show('orgLine', r.success);
    if (!r.success) { fail(r.message); return; }
    $('orgLine').textContent = (r.orgName || '') + ' のPCを使うためのアカウントを作ります。';
    show('form', true);
  }

  document.addEventListener('DOMContentLoaded', () => void init());
})();
