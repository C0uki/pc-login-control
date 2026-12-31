/*
 * 運営者用の組織一覧（/operator）。Basic 認証を知っている人だけが使える
 *   public/console/operator.js は本ファイルから `npm run build:console` で生成します。
 */
(() => {
  interface Org { orgName: string; orgCode: string; createdAt: string; users: number; userLimit: number | null; lastUsedAt: string | null; }

  const day = (iso: string | null): string => (iso ? new Date(iso).toLocaleDateString('ja-JP') : 'なし');
  const el = (tag: string, cls: string, content: string | Node[]): HTMLElement => {
    const n = document.createElement(tag);
    n.className = cls;
    if (typeof content === 'string') n.textContent = content; else n.append(...content);
    return n;
  };

  async function api<T>(body: Record<string, unknown>): Promise<T> {
    const res = await fetch('/api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const r = await res.json() as T & { success: boolean; message: string };
    if (!r.success) throw new Error(r.message);
    return r;
  }

  function limitButton(o: Org): HTMLElement {
    const b = el('button', 'ghost-btn', '人数の上限');
    b.addEventListener('click', () => {
      const v = prompt(o.orgName + ' の契約人数（空欄にすると上限なし）', o.userLimit === null ? '' : String(o.userLimit));
      if (v === null) return;
      api({ action: 'setUserLimit', orgId: o.orgCode, userLimit: v.trim() ? Number(v.normalize('NFKC')) : null })
        .then(load, (e) => alert(e instanceof Error ? e.message : String(e)));
    });
    return b;
  }

  async function load(): Promise<void> {
    const list = document.getElementById('orgs') as HTMLElement;
    try {
      const r = await api<{ orgs: Org[] }>({ action: 'listOrgs' });
      (document.getElementById('summary') as HTMLElement).textContent =
        r.orgs.length + '組織 ／ ' + r.orgs.reduce((n, o) => n + o.users, 0) + 'ユーザー';
      list.replaceChildren(...(r.orgs.length ? r.orgs.map((o) => el('li', '', [
        el('div', 'meta', [
          el('div', 'title', o.orgName),
          el('div', 'sub', o.orgCode + ' ／ 作成 ' + day(o.createdAt) + ' ／ 最終利用 ' + day(o.lastUsedAt)),
        ]),
        el('span', 'pill', o.users + (o.userLimit === null ? '' : ' / ' + o.userLimit) + '人'),
        limitButton(o),
      ])) : [el('li', 'empty', 'まだ組織がありません。')]));
    } catch (e) {
      list.replaceChildren(el('li', 'empty', '読み込めません: ' + (e instanceof Error ? e.message : String(e))));
    }
  }

  document.addEventListener('DOMContentLoaded', () => void load());
})();
