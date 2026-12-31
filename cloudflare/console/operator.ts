/*
 * 運営者用の組織一覧（/operator）。Basic 認証を知っている人だけが使える
 *   public/console/operator.js は本ファイルから `npm run build:console` で生成します。
 */
(() => {
  interface Org { orgName: string; orgCode: string; createdAt: string; users: number; lastUsedAt: string | null; }

  const day = (iso: string | null): string => (iso ? new Date(iso).toLocaleDateString('ja-JP') : 'なし');
  const el = (tag: string, cls: string, content: string | Node[]): HTMLElement => {
    const n = document.createElement(tag);
    n.className = cls;
    if (typeof content === 'string') n.textContent = content; else n.append(...content);
    return n;
  };

  async function load(): Promise<void> {
    const list = document.getElementById('orgs') as HTMLElement;
    try {
      const res = await fetch('/api', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'listOrgs' }),
      });
      const r = await res.json() as { success: boolean; message: string; orgs: Org[] };
      if (!r.success) throw new Error(r.message);
      (document.getElementById('summary') as HTMLElement).textContent =
        r.orgs.length + '組織 ／ ' + r.orgs.reduce((n, o) => n + o.users, 0) + 'ユーザー';
      list.replaceChildren(...(r.orgs.length ? r.orgs.map((o) => el('li', '', [
        el('div', 'meta', [
          el('div', 'title', o.orgName),
          el('div', 'sub', o.orgCode + ' ／ 作成 ' + day(o.createdAt) + ' ／ 最終利用 ' + day(o.lastUsedAt)),
        ]),
        el('span', 'pill', o.users + '人'),
      ])) : [el('li', 'empty', 'まだ組織がありません。')]));
    } catch (e) {
      list.replaceChildren(el('li', 'empty', '読み込めません: ' + (e instanceof Error ? e.message : String(e))));
    }
  }

  document.addEventListener('DOMContentLoaded', () => void load());
})();
