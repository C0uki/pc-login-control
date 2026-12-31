/*
 * PC Login Control — 管理コンソール
 *   public/console/app.js は本ファイルから `npm run build:console` で生成します（.js は直接編集しない）。
 */

interface BaseResult { success: boolean; message: string; code?: string; }
interface HealthResult extends BaseResult { tablesReady?: boolean; signupCodeRequired?: boolean; }
interface CreateOrgResult extends BaseResult { orgCode?: string; }
interface LoginResult extends BaseResult { token?: string; isMaster?: boolean; orgCode?: string; orgName?: string; }
interface OrgResult extends BaseResult { orgCode: string; orgName: string; registrationCode: string; autoLockMinutes: number; }
interface UserRow { userId: string; userName: string; createdAt: string; }
interface UsersResult extends BaseResult { users: UserRow[]; }
interface LogRow { timestamp: string; userId: string; userName: string; action: string; }
interface LogsResult extends BaseResult { logs: LogRow[]; }
interface ApprovalRow { requestId: string; userId: string; userName: string; deviceName: string; matchCode: string | null; createdAt: string; }
interface RequestsResult extends BaseResult { requests: ApprovalRow[]; }
interface SavedOrg { code: string; name: string; }

type TabName = 'home' | 'users' | 'logs' | 'settings';
const TABS: TabName[] = ['home', 'users', 'logs', 'settings'];

const TOKEN_KEY = 'pclc.token'; // sessionStorage: タブを閉じるまで有効
const ORG_KEY = 'pclc.org'; // localStorage: 次回のログインで組織コードを省く
const POLL_MS = 5000;

let token = '';
let currentTab: TabName = 'home';
let approvalsKey = '';
let editing: UserRow | null = null;
let toastTimer = 0;

// ---------- DOM ----------
const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const inp = (id: string): HTMLInputElement => $<HTMLInputElement>(id);
const show = (id: string, visible: boolean): void => { $(id).classList.toggle('hidden', !visible); };
const on = (id: string, type: string, fn: (e: Event) => void): void => $(id).addEventListener(type, fn);

function el(tag: string, className = '', content: string | Node[] = ''): HTMLElement {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (typeof content === 'string') n.textContent = content; else n.append(...content);
  return n;
}
function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', className, label) as HTMLButtonElement;
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}
function setError(id: string, message: string): void {
  $(id).textContent = message;
  show(id, Boolean(message));
}
function toast(message: string, kind: 'ok' | 'error' = 'ok'): void {
  $('toast').textContent = message;
  $('toast').className = 'msg ' + kind;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => show('toast', false), kind === 'ok' ? 4000 : 10000);
}
const emptyRow = (message: string): HTMLElement => el('li', 'empty', message);
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const time = d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === new Date().toDateString()) return '今日 ' + time;
  return d.toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric', weekday: 'short' }) + ' ' + time;
}

// ---------- API ----------
/** 失敗はすべて例外にする。ログイン切れの場合はログイン画面に戻す */
async function api<T extends BaseResult>(action: string, body: Record<string, unknown> = {}): Promise<T> {
  let r: T;
  try {
    const res = await fetch('/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...body }),
    });
    r = await res.json() as T;
  } catch {
    throw new Error('サーバーに接続できません。ネットワークを確認してください。');
  }
  if (!r.success) {
    if (r.code === 'unauthorized' && token) {
      showAuth();
      setError('loginError', r.message);
    }
    throw new Error(r.message);
  }
  return r;
}
const authed = <T extends BaseResult>(action: string, body: Record<string, unknown> = {}): Promise<T> =>
  api<T>(action, { token, ...body });

/** 送信中はボタンを押せなくする */
async function busy(id: string | HTMLButtonElement, fn: () => Promise<void>, onError: (m: string) => void): Promise<void> {
  const b = typeof id === 'string' ? $<HTMLButtonElement>(id) : id;
  if (b.disabled) return;
  b.disabled = true;
  try { await fn(); } catch (e) { onError(errMsg(e)); } finally { b.disabled = false; }
}

// ---------- ログイン前 ----------
function savedOrg(): SavedOrg | null {
  try { return JSON.parse(localStorage.getItem(ORG_KEY) || 'null') as SavedOrg | null; } catch { return null; }
}

function showAuth(): void {
  token = '';
  sessionStorage.removeItem(TOKEN_KEY);
  if ($<HTMLDialogElement>('userDialog').open) $<HTMLDialogElement>('userDialog').close();
  document.title = 'PC Login Control 管理コンソール';
  $('brandSub').textContent = '管理コンソール';
  show('adminArea', false); show('logoutBtn', false); show('authArea', true);
  showLoginView();
}
function showLoginView(): void {
  const org = savedOrg();
  show('createView', false); show('loginView', true);
  show('savedOrg', Boolean(org)); show('orgCodeField', !org);
  $('savedOrgName').textContent = org ? org.name : '';
  inp('loginPw').value = '';
  setError('loginError', '');
  inp(org ? 'loginPw' : 'loginOrgCode').focus();
}

async function doLogin(orgCode: string, pw: string): Promise<void> {
  const r = await api<LoginResult>('login', { orgId: orgCode, userId: 'MASTER', passwordHash: sha256(pw), client: 'web' });
  if (!r.token || !r.isMaster) throw new Error('管理者パスワードが正しくありません。');
  token = r.token;
  sessionStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(ORG_KEY, JSON.stringify({ code: r.orgCode, name: r.orgName }));
  await enterAdmin();
}

function submitLogin(): void {
  const org = savedOrg();
  const code = org ? org.code : inp('loginOrgCode').value.trim();
  const pw = inp('loginPw').value;
  const fail = (m: string): void => setError('loginError', m);
  if (!code) { fail('組織コードを入力してください。'); return; }
  if (!pw) { fail('管理者パスワードを入力してください。'); return; }
  fail('');
  void busy('loginBtn', () => doLogin(code, pw), fail);
}

function submitCreate(): void {
  const pw = inp('createPw').value;
  const fail = (m: string): void => setError('createError', m);
  if (!inp('orgName').value.trim()) { fail('組織名を入力してください。'); return; }
  if (pw.length < 8) { fail('管理者パスワードは8文字以上にしてください。'); return; }
  if (pw !== inp('createPw2').value) { fail('確認用のパスワードが一致しません。'); return; }
  fail('');
  void busy('createBtn', async () => {
    const r = await api<CreateOrgResult>('createOrg', {
      orgName: inp('orgName').value, masterPasswordHash: sha256(pw), signupCode: inp('signupCode').value,
    });
    $<HTMLFormElement>('createView').reset();
    try {
      await doLogin(r.orgCode || '', pw);
    } catch (e) { // 作成は済んでいるので、作り直しではなくログインへ案内する
      showAuth();
      inp('loginOrgCode').value = r.orgCode || '';
      setError('loginError', '組織は作成できました（組織コード: ' + r.orgCode + '）。ログインしてください。' + errMsg(e));
    }
  }, fail);
}

// ---------- ログイン後 ----------
async function enterAdmin(): Promise<void> {
  const org = await authed<OrgResult>('getOrg');
  $('brandSub').textContent = org.orgName;
  document.querySelectorAll('.org-code').forEach((n) => { n.textContent = org.orgCode; });
  $('formUrl').textContent = location.origin + '/register?org=' + org.orgCode;
  setAutoLockValue(org.autoLockMinutes);
  inp('regCode').value = org.registrationCode;
  showRegState(org.registrationCode);
  approvalsKey = '';
  show('authArea', false); show('adminArea', true); show('logoutBtn', true);
  show('guide', false);
  switchTab('home');
}

function switchTab(name: TabName): void {
  currentTab = name;
  TABS.forEach((t) => show('tab-' + t, t === name));
  document.querySelectorAll<HTMLElement>('.tab').forEach((b) => {
    if (b.dataset.tab === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  show('toast', false);
  if (name === 'home') { void loadApprovals(); void loadLogs('recentLogs', 5); void loadGuide(); }
  if (name === 'users') void loadUsers();
  if (name === 'logs') void loadLogs('logList', 200);
}

async function loadGuide(): Promise<void> {
  try { show('guide', (await authed<UsersResult>('listUsers')).users.length === 0); } catch { /* 案内なので出さないだけ */ }
}

// ---------- 承認 ----------
async function loadApprovals(): Promise<void> {
  if (!token) return;
  let requests: ApprovalRow[];
  try {
    requests = (await authed<RequestsResult>('listRequests')).requests;
  } catch (e) {
    $('liveState').textContent = '更新できません: ' + errMsg(e);
    return;
  }
  $('liveState').textContent = '自動で更新中';
  const n = requests.length;
  $('pendingBadge').textContent = String(n);
  $('pendingBadge').setAttribute('aria-label', '承認待ち ' + n + '件');
  show('pendingBadge', n > 0);
  document.title = (n ? '(' + n + ') ' : '') + 'PC Login Control 管理コンソール';

  // 変化がないときは描き直さない（押そうとしたボタンが入れ替わるのを防ぐ）
  const key = requests.map((r) => r.requestId).join();
  const ul = $('approvalList');
  if (key === approvalsKey && ul.childElementCount) return;
  approvalsKey = key;
  ul.replaceChildren(...(n ? requests.map(approvalRow) : [emptyRow('承認待ちはありません。依頼が届くと、ここに表示されます。')]));
}

function approvalRow(req: ApprovalRow): HTMLElement {
  const name = req.userName || req.userId;
  const decide = (decision: 'approve' | 'deny') => (): void => {
    if (ok.disabled) return;
    ok.disabled = no.disabled = true;
    authed('respondRequest', { requestId: req.requestId, decision })
      .then((r) => toast(name + ' さんの依頼を' + r.message), (e) => toast(errMsg(e), 'error'))
      .then(() => { approvalsKey = '-'; return loadApprovals(); })
      .finally(() => { ok.disabled = no.disabled = false; });
  };
  const ok = button('承認', 'primary-btn', decide('approve'));
  const no = button('拒否', 'danger-btn', decide('deny'));
  return el('li', 'approval', [
    el('div', 'match', [el('span', 'sub', '確認番号'), el('strong', '', req.matchCode || '--')]),
    el('div', 'meta', [
      el('div', 'title', name + ' さん'),
      el('div', 'sub', 'PC: ' + req.deviceName + ' ／ ' + fmtTime(req.createdAt)),
      el('div', 'sub', 'PCの画面と同じ番号なら承認してください'),
    ]),
    el('div', 'actions', [no, ok]),
  ]);
}

// ---------- ログ ----------
const LOG_LABELS: Record<string, string> = {
  login: '利用開始', 'login(mobile)': '利用開始（スマホ承認）', logout: '利用終了',
};
async function loadLogs(listId: string, limit: number): Promise<void> {
  const ul = $(listId);
  if (!ul.childElementCount) ul.replaceChildren(emptyRow('読み込み中…'));
  try {
    const { logs } = await authed<LogsResult>('getLogs', { limit });
    ul.replaceChildren(...(logs.length ? logs.map((log) => el('li', '', [
      el('div', 'meta', [
        el('div', 'title', log.userName || log.userId),
        el('div', 'sub', 'ID: ' + log.userId),
      ]),
      el('span', 'pill' + (log.action === 'logout' ? '' : ' ok'), LOG_LABELS[log.action] || log.action),
      el('time', 'sub', fmtTime(log.timestamp)),
    ])) : [emptyRow('まだ利用の記録はありません。')]));
  } catch (e) { ul.replaceChildren(emptyRow(errMsg(e))); }
}

// ---------- ユーザー ----------
async function loadUsers(): Promise<void> {
  const ul = $('userList');
  if (!ul.childElementCount) ul.replaceChildren(emptyRow('読み込み中…'));
  try {
    const { users } = await authed<UsersResult>('listUsers');
    ul.replaceChildren(...(users.length ? users.map((u) => el('li', '', [
      el('div', 'meta', [el('div', 'title', u.userName || u.userId), el('div', 'sub', 'ID: ' + u.userId)]),
      el('div', 'actions', [
        button('編集', 'ghost-btn', () => openUserDialog(u)),
        button('削除', 'danger-btn', () => void deleteUser(u)),
      ]),
    ])) : [emptyRow('まだユーザーがいません。「ユーザーを登録」から追加してください。')]));
  } catch (e) { ul.replaceChildren(emptyRow(errMsg(e))); }
}

function openUserDialog(user: UserRow | null): void {
  editing = user;
  $('userDialogTitle').textContent = user ? 'ユーザーを編集' : 'ユーザーを登録';
  $('userSave').textContent = user ? '保存' : '登録';
  $('uPwLabel').textContent = user ? '新しいパスワード（変更する場合だけ）' : '初期パスワード';
  $('uPwHint').textContent = user
    ? '入力すると今のパスワードは使えなくなり、スマホは再ログインが必要になります。'
    : '本人に伝えるため、入力した文字が表示されます。';
  inp('uId').value = user ? user.userId : '';
  inp('uId').disabled = Boolean(user);
  inp('uName').value = user ? user.userName : '';
  inp('uPw').value = '';
  setError('userError', '');
  $<HTMLDialogElement>('userDialog').showModal();
  inp(user ? 'uName' : 'uId').focus();
}

function saveUser(): void {
  const user = editing;
  const id = inp('uId').value.trim();
  const pw = inp('uPw').value;
  const fail = (m: string): void => setError('userError', m);
  if (!id) { fail('ユーザーIDを入力してください。'); return; }
  if (!user && !pw) { fail('初期パスワードを入力してください。'); return; }
  fail('');
  void busy('userSave', async () => {
    const body = { newUserName: inp('uName').value, ...(pw ? { newPasswordHash: sha256(pw) } : {}) };
    await (user
      ? authed('updateUser', { targetUserId: user.userId, ...body })
      : authed('register', { newUserId: id, ...body }));
    $<HTMLDialogElement>('userDialog').close();
    switchTab('users');
    toast('「' + id + '」を' + (user ? '更新' : '登録') + 'しました。');
  }, fail);
}

async function deleteUser(u: UserRow): Promise<void> {
  if (!confirm((u.userName || u.userId) + ' さん（ID: ' + u.userId + '）を削除しますか？\nPCにもスマホにもログインできなくなります。利用ログは残ります。')) return;
  try {
    await authed('deleteUser', { targetUserId: u.userId });
    toast('「' + u.userId + '」を削除しました。');
  } catch (e) { toast(errMsg(e), 'error'); }
  void loadUsers();
}

// ---------- 設定 ----------
function setAutoLockValue(minutes: number): void {
  const sel = $<HTMLSelectElement>('autoLock');
  if (![...sel.options].some((o) => o.value === String(minutes))) sel.add(new Option(minutes + '分', String(minutes)));
  sel.value = String(minutes);
}
function showRegState(code: string): void {
  $('regState').textContent = code ? '受付中' : '停止中';
  $('regState').className = 'pill' + (code ? ' ok' : '');
  show('regShare', Boolean(code));
}
function onSubmit(id: string, fn: (submit: HTMLButtonElement) => void): void {
  on(id, 'submit', (e) => {
    e.preventDefault();
    fn($(id).querySelector('button:not([type=button])') as HTMLButtonElement);
  });
}

function copyText(text: string, btn: HTMLElement): void {
  const label = btn.dataset.label || (btn.dataset.label = btn.textContent || '');
  const done = (m: string): void => {
    btn.textContent = m;
    setTimeout(() => { btn.textContent = label; }, 1500);
  };
  navigator.clipboard.writeText(text).then(() => done('コピーしました'), () => done('コピーできません'));
}

// ---------- 初期化 ----------
async function init(): Promise<void> {
  localStorage.removeItem('pclc.apiBase'); // 旧版の接続先設定は廃止
  onSubmit('loginView', submitLogin);
  onSubmit('createView', submitCreate);
  onSubmit('userForm', saveUser);
  onSubmit('autoLockForm', (b) => void busy(b, async () => {
    toast((await authed('setAutoLock', { autoLockMinutes: Number($<HTMLSelectElement>('autoLock').value) })).message + '。');
  }, (m) => toast(m, 'error')));
  onSubmit('regForm', (b) => void busy(b, async () => {
    const code = inp('regCode').value.trim();
    const r = await authed('setRegistrationCode', { registrationCode: code });
    showRegState(code);
    toast(r.message + '。');
  }, (m) => toast(m, 'error')));

  on('showCreate', 'click', () => { show('loginView', false); show('createView', true); inp('orgName').focus(); });
  on('showLogin', 'click', showLoginView);
  on('changeOrg', 'click', () => { localStorage.removeItem(ORG_KEY); showLoginView(); });
  on('logoutBtn', 'click', () => { authed('logout').catch(() => { /* 端末側では必ずログアウトする */ }); showAuth(); });
  on('guideAdd', 'click', () => openUserDialog(null));
  on('openAdd', 'click', () => openUserDialog(null));
  on('userCancel', 'click', () => $<HTMLDialogElement>('userDialog').close());
  on('moreLogs', 'click', () => switchTab('logs'));
  on('refreshLogs', 'click', () => void loadLogs('logList', 200));
  on('gotoForm', 'click', () => { switchTab('settings'); $('regForm').scrollIntoView(); });
  on('copyFormUrl', 'click', () => copyText($('formUrl').textContent || '', $('copyFormUrl')));
  document.querySelectorAll<HTMLElement>('.copy-code').forEach((b) => {
    b.addEventListener('click', () => copyText(document.querySelector('.org-code')?.textContent || '', b));
  });
  document.querySelectorAll<HTMLElement>('.tab').forEach((b) => {
    b.addEventListener('click', () => switchTab(b.dataset.tab as TabName));
  });

  const poll = (): void => {
    if (!token || document.hidden) return;
    void loadApprovals();
    if (currentTab === 'home') void loadLogs('recentLogs', 5);
  };
  setInterval(poll, POLL_MS);
  document.addEventListener('visibilitychange', poll);

  api<HealthResult>('health').then((h) => {
    show('signupCodeRow', Boolean(h.signupCodeRequired));
    if (!h.tablesReady) setError('setupWarning', 'データベースの準備ができていません。システム提供者は「npm run migrate」を実行してください。');
  }, (e) => setError('setupWarning', errMsg(e)));

  token = sessionStorage.getItem(TOKEN_KEY) || '';
  if (!token) { showAuth(); return; }
  try { await enterAdmin(); } catch (e) { showAuth(); setError('loginError', errMsg(e)); }
}

document.addEventListener('DOMContentLoaded', () => void init());
