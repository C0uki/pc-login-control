/*
 * PC Login Control — 管理コンソール
 *   public/console/app.js は本ファイルから `npm run build:console` で生成します（.js は直接編集しない）。
 */

interface BaseResult { success: boolean; message: string; code?: string; }
interface HealthResult extends BaseResult { tablesReady?: boolean; }
interface CreateOrgResult extends BaseResult { orgCode?: string; recoveryCode?: string; }
interface LoginResult extends BaseResult { token?: string; isAdmin?: boolean; orgCode?: string; orgName?: string; }
interface OrgResult extends BaseResult { orgCode: string; orgName: string; registrationCode: string; autoLockMinutes: number;
  logRetentionDays: number; hasRecoveryCode: boolean; hasEmergencyCode: boolean; emergencyUsedAt: string | null; isMaster: boolean; hasTotp: boolean; userLimit: number | null; userId: string; userName: string; }
interface EmergencyResult extends BaseResult { emergencyCode: string; }
interface TotpResult extends BaseResult { secret: string; uri: string; }
interface UserRow { userId: string; userName: string; isAdmin: boolean; hasTotp: boolean; createdAt: string; }
interface UsersResult extends BaseResult { users: UserRow[]; }
interface LogRow { id: number; timestamp: string; userId: string; userName: string; action: string; target?: string; }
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
let isMaster = false;
let userLimit: number | null = null;
let users: UserRow[] = [];
let logQuery: Record<string, unknown> = {};
let logAction = 'getLogs';
let lastLogId = 0;
let importRows: ImportRow[] = [];
let importResult: string[][] = [];
let importBusy = false;
let importSaved = false;

/** 通信そのものの失敗。サーバーで処理されたかどうかは分からない */
class NetworkError extends Error {}
class ApiFailure extends Error { constructor(message: string, readonly code?: string) { super(message); } }

// ---------- DOM ----------
const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const inp = (id: string): HTMLInputElement => $<HTMLInputElement>(id);
const show = (id: string, visible: boolean): void => { $(id).classList.toggle('hidden', !visible); };
const dialog = (id: string): HTMLDialogElement => $<HTMLDialogElement>(id);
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
    throw new NetworkError('サーバーに接続できません。ネットワークを確認してください。');
  }
  if (!r.success) {
    if (r.code === 'unauthorized' && token) {
      showAuth();
      setError('loginError', r.message);
    }
    throw new ApiFailure(r.message, r.code);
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
  if (dialog('userDialog').open) dialog('userDialog').close();
  users = []; // 前の人の一覧を、次にログインした人に見せない
  ['userList', 'logList', 'recentLogs', 'approvalList'].forEach((id) => $(id).replaceChildren());
  document.querySelectorAll<HTMLFormElement>('#adminArea form').forEach((f) => f.reset());
  document.title = 'PC Login Control 管理コンソール';
  $('brandSub').textContent = '管理コンソール';
  show('adminArea', false); show('logoutBtn', false); show('authArea', true);
  showLoginView();
}
function showLoginView(): void {
  const org = savedOrg();
  show('createView', false); show('recoverView', false); show('loginView', true);
  show('savedOrg', Boolean(org)); show('orgCodeField', !org);
  $('savedOrgName').textContent = org ? org.name : '';
  inp('loginPw').value = '';
  inp('loginUser').value = '';
  inp('loginTotp').value = '';
  show('totpField', false);
  setError('loginError', '');
  inp(org ? 'loginPw' : 'loginOrgCode').focus();
}

async function doLogin(orgCode: string, pw: string, userId = 'MASTER', totp = ''): Promise<void> {
  const r = await api<LoginResult>('login', { orgId: orgCode, userId, passwordHash: sha256(pw), totp, client: 'web' });
  if (!r.token || !r.isAdmin) throw new Error('管理者としてログインできませんでした。');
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
  if (!pw) { fail('パスワードを入力してください。'); return; }
  fail('');
  void busy('loginBtn', async () => {
    try {
      await doLogin(code, pw, inp('loginUser').value.trim() || 'MASTER', inp('loginTotp').value);
    } catch (e) {
      if (!(e instanceof ApiFailure) || e.code !== 'totp_required') throw e;
      const asked = !$('totpField').classList.contains('hidden');
      show('totpField', true);
      inp('loginTotp').value = '';
      inp('loginTotp').focus();
      if (asked) throw e;
    }
  }, fail);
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
      orgName: inp('orgName').value, masterPasswordHash: sha256(pw),
    });
    $<HTMLFormElement>('createView').reset();
    showRecoveryCode(r.recoveryCode || '');
    try {
      await doLogin(r.orgCode || '', pw);
    } catch (e) { // 作成は済んでいるので、作り直しではなくログインへ案内する
      showAuth();
      inp('loginOrgCode').value = r.orgCode || '';
      setError('loginError', '組織は作成できました（組織コード: ' + r.orgCode + '）。ログインしてください。' + errMsg(e));
    }
  }, fail);
}

function submitRecover(): void {
  const org = inp('recOrg').value.trim(), pw = inp('recPw').value;
  const fail = (m: string): void => setError('recoverError', m);
  if (!org || !inp('recCode').value.trim()) { fail('組織コードと復旧コードを入力してください。'); return; }
  if (pw.length < 8) { fail('管理者パスワードは8文字以上にしてください。'); return; }
  if (pw !== inp('recPw2').value) { fail('確認用のパスワードが一致しません。'); return; }
  fail('');
  void busy('recoverBtn', async () => {
    const r = await api<CreateOrgResult>('resetMaster', { orgId: org, recoveryCode: inp('recCode').value, newPasswordHash: sha256(pw) });
    $<HTMLFormElement>('recoverView').reset();
    showRecoveryCode(r.recoveryCode || '');
    try {
      await doLogin(org, pw);
    } catch (e) {
      showLoginView();
      setError('loginError', 'パスワードは再設定できました。ログインしてください。' + errMsg(e));
    }
  }, fail);
}

function showRecoveryCode(code: string): void {
  $('recoveryCode').textContent = code;
  dialog('recoveryDialog').showModal();
}

// ---------- ログイン後 ----------
async function enterAdmin(): Promise<void> {
  const org = await authed<OrgResult>('getOrg');
  isMaster = org.isMaster;
  userLimit = org.userLimit;
  showTotpState(org.hasTotp);
  $('brandSub').textContent = org.orgName + (isMaster ? '' : '（' + (org.userName || org.userId) + '）');
  document.querySelectorAll('.org-code').forEach((n) => { n.textContent = org.orgCode; });
  $('formUrl').textContent = location.origin + '/register?org=' + org.orgCode;
  $('pwUrl').textContent = location.origin + '/password?org=' + org.orgCode;
  show('masterSettings', isMaster);
  setSelect('retention', org.logRetentionDays, '日');
  showRecoveryState(org.hasRecoveryCode);
  showEmergencyState(org.hasEmergencyCode, org.emergencyUsedAt);
  setSelect('autoLock', org.autoLockMinutes, '分');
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
  if (name === 'logs') void searchLogs();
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
  login: '利用開始', 'login(mobile)': '利用開始（スマホ承認）', 'login(emergency)': '利用開始（緊急解除）', logout: '利用終了',
  web_login: '管理画面にログイン', user_add: 'ユーザーを登録', user_edit: 'ユーザーを編集', user_delete: 'ユーザーを削除',
  user_password_reset: 'パスワードを再設定', admin_grant: '管理者に指定', admin_revoke: '管理者から解除',
  self_register: 'フォームから登録', password_change: 'パスワードを変更', master_recover: '復旧コードで再設定',
  recovery_issue: '復旧コードを発行', emergency_issue: '緊急解除コードを発行', emergency_off: '緊急解除コードを無効化', approve: '承認', deny: '拒否', form_open: '登録コードを設定', form_close: '登録フォームを停止',
  auto_lock: '自動ロックを変更', log_retention: 'ログの保存期間を変更', user_limit: '契約人数を変更',
  totp_on: '2段階認証を設定', totp_off: '2段階認証を解除', totp_reset: 'ほかの管理者の2段階認証を解除',
};
const PAGE = 100;
const MAX_EXPORT = 50000;

function logRow(log: LogRow): HTMLElement {
  return el('li', '', [
    el('div', 'meta', [
      el('div', 'title', log.userName || log.userId),
      el('div', 'sub', 'ID: ' + log.userId + (log.target ? ' ／ 対象: ' + log.target : '')),
    ]),
    el('span', 'pill' + (log.action.startsWith('login') ? ' ok' : ''), LOG_LABELS[log.action] || log.action),
    el('time', 'sub', fmtTime(log.timestamp)),
  ]);
}

/** ホームの「最近の利用」 */
async function loadLogs(listId: string, limit: number): Promise<void> {
  const ul = $(listId);
  if (!ul.childElementCount) ul.replaceChildren(emptyRow('読み込み中…'));
  try {
    const { logs } = await authed<LogsResult>('getLogs', { limit });
    ul.replaceChildren(...(logs.length ? logs.map(logRow) : [emptyRow('まだ利用の記録はありません。')]));
  } catch (e) { ul.replaceChildren(emptyRow(errMsg(e))); }
}

/** 日付は、この端末の時刻で0時から翌日0時まで */
function searchLogs(): Promise<void> {
  const at = (id: string, plus: number): string => {
    const v = inp(id).value;
    if (!v) return '';
    const [y, m, d] = v.split('-').map(Number);
    return new Date(y, m - 1, d + plus).toISOString();
  };
  logAction = $<HTMLSelectElement>('logKind').value;
  logQuery = { from: at('logFrom', 0), to: at('logTo', 1) };
  lastLogId = 0;
  $('logList').replaceChildren(emptyRow('読み込み中…'));
  return nextLogs();
}

async function nextLogs(): Promise<void> {
  const ul = $('logList'), query = logQuery, first = !lastLogId;
  try {
    const { logs } = await authed<LogsResult>(logAction, { ...query, limit: PAGE, before: lastLogId });
    if (query !== logQuery) return; // 待っている間に条件が変わった
    if (first) ul.replaceChildren(...(logs.length ? [] : [emptyRow('この条件の記録はありません。')]));
    ul.append(...logs.map(logRow));
    if (logs.length) lastLogId = logs[logs.length - 1].id;
    show('nextLogs', logs.length === PAGE);
  } catch (e) {
    if (query !== logQuery) return;
    if (first) { ul.replaceChildren(emptyRow(errMsg(e))); show('nextLogs', false); } else toast(errMsg(e), 'error');
  }
}

async function exportLogs(): Promise<void> {
  await searchLogs();
  const action = logAction, query = logQuery, rows: LogRow[] = [];
  let before = 0;
  while (rows.length < MAX_EXPORT) {
    const { logs } = await authed<LogsResult>(action, { ...query, limit: 1000, before });
    rows.push(...logs);
    if (logs.length < 1000) break;
    before = logs[logs.length - 1].id;
  }
  const isAudit = action === 'getAudit';
  downloadCsv((isAudit ? '操作履歴_' : '利用ログ_') + today() + '.csv', [
    ['日時', 'ユーザーID', '名前', '操作', ...(isAudit ? ['対象'] : [])],
    ...rows.map((l) => [
      new Date(l.timestamp).toLocaleString('ja-JP'), l.userId, l.userName, LOG_LABELS[l.action] || l.action,
      ...(isAudit ? [l.target || ''] : []),
    ]),
  ]);
  if (rows.length >= MAX_EXPORT) toast('件数が多いため、新しい' + MAX_EXPORT + '件だけ保存しました。期間を分けてください。', 'error');
  else toast(rows.length + '件を保存しました。');
}

function today(): string {
  const d = new Date(), two = (n: number): string => String(n).padStart(2, '0');
  return d.getFullYear() + two(d.getMonth() + 1) + two(d.getDate());
}

// ---------- ユーザー ----------
async function loadUsers(): Promise<void> {
  const ul = $('userList');
  if (!ul.childElementCount) ul.replaceChildren(emptyRow('読み込み中…'));
  try {
    users = (await authed<UsersResult>('listUsers')).users;
    renderUsers();
  } catch (e) { ul.replaceChildren(emptyRow(errMsg(e))); }
}

function renderUsers(): void {
  const key = inp('userSearch').value.trim().toLowerCase();
  const hits = users.filter((u) => (u.userId + '\n' + u.userName).toLowerCase().includes(key));
  $('userCount').textContent = users.length ? (key ? hits.length + ' / ' : '') + users.length + '人' + (userLimit === null ? '' : '（上限 ' + userLimit + '人）') : '';
  $('userList').replaceChildren(...(hits.length ? hits.map(userRow)
    : [emptyRow(users.length ? '見つかりません。' : 'まだユーザーがいません。「ユーザーを登録」か「CSVで取り込む」から追加してください。')]));
}

function userRow(u: UserRow): HTMLElement {
  const editable = isMaster || !u.isAdmin; // 管理者を変更できるのは、組織の管理者パスワードでログインした人だけ
  return el('li', '', [
    el('div', 'meta', [el('div', 'title', u.userName || u.userId), el('div', 'sub', 'ID: ' + u.userId)]),
    ...(u.isAdmin ? [el('span', 'pill ok', u.hasTotp ? '管理者・2段階認証' : '管理者')] : []),
    ...(editable ? [el('div', 'actions', [
      button('編集', 'ghost-btn', () => openUserDialog(u)),
      button('削除', 'danger-btn', () => void deleteUser(u)),
    ])] : []),
  ]);
}

// ---------- CSV 取り込み ----------
function openImport(): void {
  importRows = []; importResult = []; importSaved = false;
  inp('importFile').value = '';
  show('importPick', true); setError('importError', '');
  ['importPreview', 'importRun', 'importDone', 'importStart'].forEach((id) => show(id, false));
  dialog('importDialog').showModal();
}

async function readImport(): Promise<void> {
  const file = inp('importFile').files?.[0];
  importRows = [];
  setError('importError', ''); show('importPreview', false); show('importStart', false);
  if (!file) return;
  try {
    if (file.size > 1024 * 1024) throw new Error('ファイルが大きすぎます（1MBまで）。');
    const text = decodeCsv(await file.arrayBuffer());
    const { users: now } = await authed<UsersResult>('listUsers');
    const plan = planImport(text, new Set(now.map((u) => u.userId)));
    importRows = plan.ready;
    $('importSummary').textContent =
      '登録する: ' + plan.ready.length + '人 ／ 登録済み（変更しません）: ' + plan.existing.length + '人 ／ エラー: ' + plan.errors.length + '行';
    $('importIssues').replaceChildren(
      ...plan.errors.map((m) => el('li', '', m)), ...plan.existing.map((id) => el('li', '', '登録済み: ' + id)),
    );
    show('importPreview', true);
    show('importStart', plan.ready.length > 0);
    $('importStart').textContent = plan.ready.length + '人を取り込む';
  } catch (e) { setError('importError', errMsg(e)); }
}

/** 1人ずつ送る（パスワード処理のCPU時間を、1回の通信に集中させないため） */
async function runImport(): Promise<void> {
  const rows = importRows, failed: string[] = [];
  importBusy = true;
  show('importPick', false); show('importPreview', false); show('importStart', false); show('importRun', true);
  $<HTMLButtonElement>('importClose').disabled = true;
  const bar = $<HTMLProgressElement>('importProgress');
  bar.max = rows.length;
  let stopped = '';
  for (let i = 0; i < rows.length && !stopped; i++) {
    const { userId, userName, line } = rows[i];
    const password = rows[i].password || randomPassword();
    bar.value = i;
    $('importStatus').textContent = (i + 1) + ' / ' + rows.length + '人目を登録しています。画面を閉じないでください。';
    const send = (): Promise<BaseResult> =>
      authed('register', { newUserId: userId, newUserName: userName, newPasswordHash: sha256(password) });
    let retried = false;
    try {
      await send().catch((e) => {
        if (!(e instanceof NetworkError)) throw e;
        retried = true; // 応答だけが届かなかった可能性があるので、もう一度送って確かめる
        return new Promise((ok) => setTimeout(ok, 1500)).then(send);
      });
      importResult.push([userId, userName, password]);
    } catch (e) {
      if (retried && e instanceof ApiFailure && e.code === 'duplicate') importResult.push([userId, userName, password]);
      else {
        failed.push(line + '行目（' + userId + '）: ' + errMsg(e));
        if (e instanceof ApiFailure && e.code === 'user_limit') stopped = '契約人数の上限に達したため、途中で止めました。';
        else if (e instanceof NetworkError || !token) stopped = '途中で止まりました。同じファイルを取り込み直すと、続きから登録できます。';
      }
    }
  }
  bar.value = rows.length;
  importBusy = false;
  $<HTMLButtonElement>('importClose').disabled = false;
  $('importStatus').textContent = importResult.length + '人を登録しました。' + (failed.length ? failed.length + '人は登録できませんでした。' : '') + stopped;
  $('importSummary').textContent = '';
  $('importIssues').replaceChildren(...failed.map((m) => el('li', '', m)));
  show('importPreview', failed.length > 0);
  show('importDone', importResult.length > 0);
  if (token) void loadUsers();
}

function saveImportResult(): void {
  downloadCsv('ユーザー一覧_' + today() + '.csv', [['ユーザーID', '名前', 'パスワード'], ...importResult]);
  importSaved = true;
}

function closeImport(): void {
  if (importBusy) return;
  if (importResult.length && !importSaved && !confirm('IDとパスワードの一覧をまだ保存していません。閉じると、パスワードは二度と表示できません。閉じますか？')) return;
  importResult = [];
  dialog('importDialog').close();
}

// ---------- ユーザーの登録・編集 ----------
function openUserDialog(user: UserRow | null): void {
  editing = user;
  $('userDialogTitle').textContent = user ? 'ユーザーを編集' : 'ユーザーを登録';
  $('userSave').textContent = user ? '保存' : '登録';
  $('uPwLabel').textContent = user ? '新しいパスワード（変更する場合だけ・8文字以上）' : '初期パスワード（8文字以上）';
  $('uPwHint').textContent = user
    ? '入力すると今のパスワードは使えなくなり、スマホは再ログインが必要になります。'
    : '本人に伝えるため、入力した文字が表示されます。';
  inp('uId').value = user ? user.userId : '';
  inp('uId').disabled = Boolean(user);
  inp('uName').value = user ? user.userName : '';
  inp('uPw').value = '';
  inp('uAdmin').checked = Boolean(user && user.isAdmin);
  show('uAdminRow', isMaster);
  show('uTotpReset', Boolean(isMaster && user && user.hasTotp));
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
  if (pw && pw.length < 8) { fail('パスワードは8文字以上にしてください。'); return; }
  fail('');
  void busy('userSave', async () => {
    const body = { newUserName: inp('uName').value, ...(pw ? { newPasswordHash: sha256(pw) } : {}) };
    const admin = isMaster ? { isAdmin: inp('uAdmin').checked } : {};
    if (user) await authed('updateUser', { targetUserId: user.userId, ...body, ...admin });
    else {
      await authed('register', { newUserId: id, ...body });
      if (admin.isAdmin) await authed('updateUser', { targetUserId: id, newUserName: body.newUserName, ...admin });
    }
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
function setSelect(id: string, value: number, unit: string): void {
  const sel = $<HTMLSelectElement>(id);
  if (![...sel.options].some((o) => o.value === String(value))) sel.add(new Option(value + unit, String(value)));
  sel.value = String(value);
}
function showRecoveryState(issued: boolean): void {
  $('recoveryState').textContent = issued ? '発行済み' : '未発行';
  $('recoveryState').className = 'pill' + (issued ? ' ok' : '');
}
function showEmergencyState(issued: boolean, usedAt: string | null): void {
  $('emergencyState').textContent = issued ? '発行済み' : '未発行';
  $('emergencyState').className = 'pill' + (issued ? ' ok' : '');
  show('emergencyOff', issued);
  show('emergencyAlert', Boolean(usedAt));
  if (usedAt) $('emergencyAlertText').textContent = '緊急解除コードが使われました（' + fmtTime(usedAt) + '）。もう一度使われないように、発行し直すことをおすすめします。';
}
function showTotpState(enabled: boolean): void {
  $('totpState').textContent = enabled ? '設定済み' : '未設定';
  $('totpState').className = 'pill' + (enabled ? ' ok' : '');
  $('totpSubmit').textContent = enabled ? '解除' : '設定を始める';
  $('totpForm').dataset.enabled = enabled ? '1' : '';
  show('totpSetup', false);
}
function submitTotp(b: HTMLButtonElement): void {
  const enabled = Boolean($('totpForm').dataset.enabled);
  if (enabled && !confirm('2段階認証を解除しますか？ パスワードだけでログインできるようになります。')) return;
  void busy(b, async () => {
    const proof = { passwordHash: sha256(inp('totpPw').value) };
    if (enabled) {
      toast((await authed('disableTotp', proof)).message + '。');
      showTotpState(false);
    } else {
      const r = await authed<TotpResult>('startTotp', proof);
      $('totpSecret').textContent = r.secret;
      $<HTMLAnchorElement>('totpLink').href = r.uri;
      show('totpQr', drawQr($<HTMLCanvasElement>('totpQr'), r.uri));
      inp('totpCode').value = '';
      show('totpSetup', true);
      inp('totpCode').focus();
    }
    inp('totpPw').value = '';
  }, (m) => toast(m, 'error'));
}
async function resetUserTotp(): Promise<void> {
  const u = editing;
  if (!u || !confirm((u.userName || u.userId) + ' さんの2段階認証を解除しますか？ 本人からの依頼か、必ず確かめてください。')) return;
  await authed('resetUserTotp', { targetUserId: u.userId });
  dialog('userDialog').close();
  toast('2段階認証を解除しました。');
  void loadUsers();
}

/** 重要な操作で送る、管理者パスワードの再確認 */
const masterProof = (id: string): Record<string, string> =>
  ({ token, orgId: $('adminArea').querySelector('.org-code')?.textContent || '', userId: 'MASTER', passwordHash: sha256(inp(id).value) });

function changeMasterPassword(b: HTMLButtonElement): void {
  const pw = inp('mNew').value, fail = (m: string): void => toast(m, 'error');
  if (pw.length < 8) { fail('新しい管理者パスワードは8文字以上にしてください。'); return; }
  if (pw !== inp('mNew2').value) { fail('確認用のパスワードが一致しません。'); return; }
  void busy(b, async () => {
    const proof = masterProof('mOld'), hadTotp = Boolean($('totpForm').dataset.enabled);
    await api('changePassword', { ...proof, newPasswordHash: sha256(pw) });
    $<HTMLFormElement>('masterPwForm').reset();
    // 変更するとログイン中のトークンも無効になるため、入り直す
    if (hadTotp) {
      showAuth();
      setError('loginError', '管理者パスワードを変更しました。新しいパスワードでログインしてください。');
      return;
    }
    await doLogin(proof.orgId, pw);
    toast('管理者パスワードを変更しました。');
  }, fail);
}

function deleteOrg(b: HTMLButtonElement): void {
  if (!confirm('組織「' + inp('delName').value + '」と、すべてのユーザー・ログを削除します。元に戻せません。よろしいですか？')) return;
  void busy(b, async () => {
    await api('deleteOrg', { ...masterProof('delPw'), confirmName: inp('delName').value });
    $<HTMLFormElement>('deleteOrgForm').reset();
    localStorage.removeItem(ORG_KEY);
    showAuth();
    alert('組織を削除しました。');
  }, (m) => toast(m, 'error'));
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
  onSubmit('recoverView', submitRecover);
  onSubmit('logFilter', (b) => void busy(b, searchLogs, (m) => toast(m, 'error')));
  onSubmit('retentionForm', (b) => {
    const days = Number($<HTMLSelectElement>('retention').value);
    if (days && !confirm(days + '日より古いログは、次の自動処理で削除されます。元に戻せません。よろしいですか？')) return;
    void busy(b, async () => {
      toast((await authed('setLogRetention', { logRetentionDays: days })).message + '。');
    }, (m) => toast(m, 'error'));
  });
  onSubmit('masterPwForm', changeMasterPassword);
  onSubmit('recoveryForm', (b) => void busy(b, async () => {
    const r = await api<CreateOrgResult>('issueRecoveryCode', masterProof('recoveryPw'));
    inp('recoveryPw').value = '';
    showRecoveryState(true);
    showRecoveryCode(r.recoveryCode || '');
  }, (m) => toast(m, 'error')));
  onSubmit('emergencyForm', (b) => void busy(b, async () => {
    const r = await api<EmergencyResult>('issueEmergencyCode', masterProof('emergencyPw'));
    inp('emergencyPw').value = '';
    showEmergencyState(true, null);
    $('emergencyCode').textContent = r.emergencyCode;
    dialog('emergencyDialog').showModal();
  }, (m) => toast(m, 'error')));
  on('emergencyOff', 'click', () => {
    if (!confirm('緊急解除コードを無効にしますか？ インターネットにつながらないPCは、つながるまで開けられなくなります。')) return;
    void busy('emergencyOff', async () => {
      toast((await authed('disableEmergencyCode')).message + '。');
      showEmergencyState(false, null);
    }, (m) => toast(m, 'error'));
  });
  on('emergencyGo', 'click', () => { switchTab('settings'); $('emergencyForm').scrollIntoView(); });
  on('copyEmergency', 'click', () => copyText($('emergencyCode').textContent || '', $('copyEmergency')));
  on('emergencyOk', 'click', () => { dialog('emergencyDialog').close(); $('emergencyCode').textContent = ''; });
  on('emergencyDialog', 'cancel', (e) => e.preventDefault());
  onSubmit('deleteOrgForm', deleteOrg);
  onSubmit('totpForm', submitTotp);
  onSubmit('totpSetup', (b) => void busy(b, async () => {
    toast((await authed('enableTotp', { totp: inp('totpCode').value })).message + '。');
    showTotpState(true);
  }, (m) => toast(m, 'error')));
  on('copyTotp', 'click', () => copyText($('totpSecret').textContent || '', $('copyTotp')));
  on('uTotpReset', 'click', () => void busy('uTotpReset', resetUserTotp, (m) => setError('userError', m)));
  on('showRecover', 'click', () => {
    inp('recOrg').value = savedOrg()?.code || inp('loginOrgCode').value;
    setError('recoverError', '');
    show('loginView', false); show('recoverView', true); inp('recOrg').focus();
  });
  on('recoverBack', 'click', showLoginView);
  on('copyRecovery', 'click', () => copyText($('recoveryCode').textContent || '', $('copyRecovery')));
  on('recoveryOk', 'click', () => { dialog('recoveryDialog').close(); $('recoveryCode').textContent = ''; });
  on('recoveryDialog', 'cancel', (e) => e.preventDefault()); // Esc で消えて控え損ねるのを防ぐ
  on('copyPwUrl', 'click', () => copyText($('pwUrl').textContent || '', $('copyPwUrl')));
  on('nextLogs', 'click', () => void busy('nextLogs', nextLogs, (m) => toast(m, 'error')));
  on('exportLogs', 'click', () => void busy('exportLogs', exportLogs, (m) => toast(m, 'error')));
  on('userSearch', 'input', renderUsers);
  on('exportUsers', 'click', () => void busy('exportUsers', async () => {
    users = (await authed<UsersResult>('listUsers')).users;
    renderUsers();
    downloadCsv('ユーザー_' + today() + '.csv', [['ユーザーID', '名前', '権限', '登録日'],
      ...users.map((u) => [u.userId, u.userName, u.isAdmin ? '管理者' : '利用者', new Date(u.createdAt).toLocaleDateString('ja-JP')])]);
  }, (m) => toast(m, 'error')));
  on('openImport', 'click', openImport);
  on('importTemplate', 'click', () => downloadCsv('ユーザー取り込み_ひな形.csv',
    [['ユーザーID', '名前', 'パスワード'], ['yamada', '山田 太郎', ''], ['suzuki', '鈴木 花子', '']]));
  on('importFile', 'change', () => void readImport());
  on('importStart', 'click', () => void runImport());
  on('importSave', 'click', saveImportResult);
  on('importCopy', 'click', () => {
    navigator.clipboard.writeText(importResult.map((row) => row.join('\t')).join('\n')).then(
      () => { importSaved = true; $('importCopy').textContent = 'コピーしました'; },
      () => { $('importCopy').textContent = 'コピーできません'; },
    );
  });
  on('importClose', 'click', closeImport);
  on('importDialog', 'cancel', (e) => { e.preventDefault(); closeImport(); });
  window.addEventListener('beforeunload', (e) => { if (importBusy || (importResult.length && !importSaved)) e.preventDefault(); });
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
    if (!h.tablesReady) setError('setupWarning', 'データベースの準備ができていません。システム提供者は「npm run migrate」を実行してください。');
  }, (e) => setError('setupWarning', errMsg(e)));

  token = sessionStorage.getItem(TOKEN_KEY) || '';
  if (!token) { showAuth(); return; }
  try { await enterAdmin(); } catch (e) { showAuth(); setError('loginError', errMsg(e)); }
}

document.addEventListener('DOMContentLoaded', () => void init());
