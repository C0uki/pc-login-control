// ローカルの Worker + D1 を一時フォルダーで起動して API を通しで確認する（本番には接続しません）
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 8798;
const BASE = `http://127.0.0.1:${PORT}`;
const cwd = new URL('..', import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), 'pclc-'));
const wrangler = join(cwd, 'node_modules/.bin/wrangler');
const sh = (...a) => execFileSync(wrangler, [...a, '--local', '--persist-to', dir], { cwd, encoding: 'utf8', stdio: 'pipe' });
const sql = (q) => JSON.parse(sh('d1', 'execute', 'DB', '--json', '--command', q))[0].results;
const sha = (s) => createHash('sha256').update(s).digest('hex');
let ipSeq = 0;
const newIp = () => `10.0.0.${++ipSeq}`;
const BASIC = { Authorization: 'Basic ' + btoa('u:p') };
const api = async (action, body = {}, ip = '10.1.1.1', headers = {}) =>
  (await fetch(`${BASE}/api`, {
    method: 'POST', headers: { 'CF-Connecting-IP': ip, ...headers }, body: JSON.stringify({ action, ...body }),
  })).json();

let proc, org, admin;
const legacyId = '11111111-2222-4333-8444-555555555555';

before(async () => {
  // 旧スキーマに既存の組織がある状態から移行する
  sh('d1', 'execute', 'DB', '--file', 'migrations/0001_init.sql');
  sql(`insert into organizations (org_id, name, master_pass_hash) values ('${legacyId}', '旧組織', '${sha('oldmaster')}')`);
  sql(`insert into users (org_id, user_id, user_name, hashed_password) values ('${legacyId}', 'old', '旧ユーザー', '${sha('oldpw')}')`);
  sh('d1', 'migrations', 'apply', 'DB');
  sql("insert into approval_requests (request_id, org_id, user_id, created_at) values ('old', '" + legacyId + "', 'old', '2020-01-01T00:00:00.000Z')");
  const vars = join(dir, 'vars');
  writeFileSync(vars, 'BASIC_USER=u\nBASIC_PASS=p\n');
  proc = spawn(wrangler, ['dev', '--local', '--persist-to', dir, '--port', String(PORT), '--env-file', vars], { cwd, stdio: 'ignore', detached: true });
  for (let i = 0; ; i++) {
    try { await fetch(`${BASE}/api`); break; } catch { assert.ok(i < 100, 'Worker が起動しません'); await new Promise((r) => setTimeout(r, 300)); }
  }
  org = await api('createOrg', { orgName: 'テスト事務所', masterPasswordHash: sha('masterpass') }, undefined, BASIC);
  admin = (await api('login', { orgId: org.orgCode, passwordHash: sha('masterpass'), client: 'web' })).token;
  const r = await api('register', { token: admin, newUserId: 'yamada', newUserName: '山田', newPasswordHash: sha('pw') });
  assert.equal(r.success, true, r.message);
}, { timeout: 60_000 });

after(() => {
  if (proc) process.kill(-proc.pid);
  rmSync(dir, { recursive: true, force: true });
});

const logs = async () => (await api('getLogs', { token: admin })).logs;

test('Basic 認証は管理画面だけにかかり、登録フォームは開ける', async () => {
  for (const p of ['/', '/index.html', '/console/app.js', '/register/', '/REGISTER', '//register', '/operator', '/operator.html', '/console/operator.js', '/console/csv.js', '/console/qr.js']) {
    assert.equal((await fetch(BASE + p, { redirect: 'manual' })).status, 401, p);
  }
  for (const p of ['/register?org=X', '/register.html?org=X', '/styles.css', '/console/register.js', '/console/sha256.js', '/password', '/console/password.js']) {
    const res = await fetch(BASE + p);
    assert.equal(res.status, 200, p);
    assert.match(res.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  }
});

test('組織の作成には、同じサイトからの Basic 認証が必要', async () => {
  const count = () => sql('select count(*) n from organizations')[0].n;
  const n = count();
  const create = (headers, action = 'createOrg') => fetch(`${BASE}/api`, {
    method: 'POST', headers, body: JSON.stringify({ action, orgName: '不正', masterPasswordHash: sha('x') }),
  });
  const wrong = { Authorization: 'Basic ' + btoa('u:x') };
  for (const res of [
    await create({}), await create({}, ' createOrg '), await create(wrong),
    await create({ ...BASIC, 'Sec-Fetch-Site': 'cross-site' }), await create({ ...BASIC, 'Sec-Fetch-Site': 'same-site' }),
  ]) {
    assert.equal(res.status, 401);
    assert.match(res.headers.get('WWW-Authenticate'), /^Basic /);
    assert.equal((await res.json()).code, 'basic_auth');
  }
  assert.equal(count(), n);
  assert.equal((await (await create({ ...BASIC, 'Sec-Fetch-Site': 'same-origin' })).json()).success, true);
  assert.equal(count(), n + 1);
});

test('組織コードは表記ゆれを吸収し、組織IDも使える', async () => {
  assert.match(org.orgCode, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  const zenkaku = org.orgCode.toLowerCase().replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
  for (const id of [org.orgCode, org.orgCode.replace('-', '').toLowerCase(), zenkaku, org.orgId]) {
    assert.equal((await api('orgInfo', { orgId: id })).orgName, 'テスト事務所', id);
  }
});

test('既存組織: コードが発行され、旧形式のパスワードは認証時に置き換わる', async () => {
  const before = sql(`select org_code from organizations where org_id = '${legacyId}'`)[0].org_code;
  assert.equal(before.length, 8);
  assert.equal((await api('login', { orgId: before, userId: 'old', passwordHash: sha('bad') })).success, false);
  for (let i = 0; i < 2; i++) {
    assert.equal((await api('login', { orgId: before, userId: 'old', passwordHash: sha('oldpw') })).success, true);
    assert.equal((await api('login', { orgId: legacyId, passwordHash: sha('oldmaster') })).isMaster, true);
  }
  assert.match(sql(`select hashed_password h from users where user_id = 'old'`)[0].h, /^pbkdf2\$/);
  assert.match(sql(`select master_pass_hash h from organizations where org_id = '${legacyId}'`)[0].h, /^pbkdf2\$/);
});

test('ログインは5回失敗すると、正しいパスワードでも制限される（同時送信でも）', async () => {
  const ip = newIp();
  const tries = await Promise.all(Array.from({ length: 12 }, () => api('login', { orgId: org.orgCode, userId: 'yamada', passwordHash: sha('x') }, ip)));
  assert.equal(tries.filter((r) => /正しくありません/.test(r.message)).length, 5);
  assert.match((await api('login', { orgId: org.orgCode, userId: 'yamada', passwordHash: sha('pw') }, ip)).message, /試行回数/);
  // 別の場所からの本人は締め出されない
  assert.equal((await api('login', { orgId: org.orgCode, userId: 'yamada', passwordHash: sha('pw') }, newIp())).success, true);
});

test('組織コードの総当たりは制限される', async () => {
  const ip = newIp();
  for (let i = 0; i < 20; i++) await api('orgInfo', { orgId: 'AAAAAAAA' }, ip);
  assert.match((await api('orgInfo', { orgId: org.orgCode }, ip)).message, /試行回数/);
});

test('利用ログは PC だけに残り、ログアウトはトークンの持ち主だけが1回記録できる', async () => {
  const n = (await logs()).length;
  await api('login', { orgId: org.orgCode, userId: 'yamada', passwordHash: sha('pw'), client: 'mobile' });
  assert.equal((await logs()).length, n);
  const pc = await api('login', { orgId: org.orgCode, userId: 'yamada', passwordHash: sha('pw'), client: 'pc' });
  assert.equal(pc.autoLockMinutes, 15);
  assert.equal((await api('logout', { orgId: org.orgId, userId: 'yamada', userName: '偽造' })).success, false);
  await api('logout', { token: 'x' });
  await api('logout', { token: pc.token });
  await api('logout', { token: pc.token });
  assert.deepEqual((await logs()).slice(0, 2).map((l) => l.action), ['logout', 'login']);
  assert.equal((await logs()).length, n + 2);
  assert.equal((await api('getLogs', { token: pc.token })).code, 'unauthorized');
});

test('スマホ承認: 確認番号が一致し、最新の1件だけ残り、ログは PC が受け取ったとき1件だけ', async () => {
  const phone = (await api('login', { orgId: org.orgCode, userId: 'yamada', passwordHash: sha('pw'), client: 'mobile' })).token;
  const ip = newIp();
  const old = await api('requestApproval', { orgId: org.orgCode, userId: 'yamada', deviceName: 'PC-1' }, ip);
  const req = await api('requestApproval', { orgId: org.orgCode, userId: 'yamada', deviceName: 'PC-1' }, ip);
  const list = (await api('listRequests', { token: phone })).requests;
  assert.deepEqual(list.map((r) => [r.requestId, r.matchCode]), [[req.requestId, req.matchCode]]);
  assert.match(req.matchCode, /^\d\d$/);
  const n = (await logs()).length;
  const decide = (id, decision = 'approve') => api('respondRequest', { token: phone, requestId: id, decision });
  assert.equal((await decide(old.requestId)).success, false);
  assert.equal((await decide(req.requestId)).success, true);
  assert.equal((await decide(req.requestId, 'deny')).success, false);
  assert.equal((await logs()).length, n);
  const check = () => api('checkApproval', { orgId: org.orgCode, requestId: req.requestId });
  const a = await check();
  assert.equal(a.status, 'approved');
  assert.equal((await check()).token, a.token);
  assert.equal((await logs()).length, n + 1);
  await api('logout', { token: a.token });
  assert.equal((await logs())[0].action, 'logout');
  assert.equal((await api('checkApproval', { orgId: org.orgCode, requestId: old.requestId })).status, 'expired');
});

test('他人の依頼は承認できず、連続送信は制限される', async () => {
  await api('register', { token: admin, newUserId: 'sato', newUserName: '佐藤', newPasswordHash: sha('pw2') });
  const sato = (await api('login', { orgId: org.orgCode, userId: 'sato', passwordHash: sha('pw2'), client: 'mobile' })).token;
  const ip = newIp();
  const req = await api('requestApproval', { orgId: org.orgCode, userId: 'yamada' }, ip);
  assert.equal((await api('listRequests', { token: sato })).requests.length, 0);
  assert.equal((await api('respondRequest', { token: sato, requestId: req.requestId, decision: 'approve' })).success, false);
  assert.equal((await api('listUsers', { token: sato })).success, false);
  await api('cancelApproval', { orgId: org.orgCode, requestId: req.requestId });
  assert.equal((await api('listRequests', { token: admin })).requests.length, 0);
  for (let i = 0; i < 4; i++) await api('requestApproval', { orgId: org.orgCode, userId: 'yamada' }, ip);
  assert.match((await api('requestApproval', { orgId: org.orgCode, userId: 'yamada' }, ip)).message, /試行回数/);
});

test('ユーザー: 上書き登録を防ぎ、編集・再設定・削除ができる', async () => {
  const add = await api('register', { token: admin, newUserId: 'yamada', newPasswordHash: sha('evil') });
  assert.match(add.message, /既に登録/);
  assert.equal((await api('register', { token: admin, newUserId: 'master', newPasswordHash: sha('a') })).success, false);
  const phone = (await api('login', { orgId: org.orgCode, userId: 'yamada', passwordHash: sha('pw'), client: 'mobile' })).token;
  await api('updateUser', { token: admin, targetUserId: 'yamada', newUserName: '山田 太郎' });
  assert.equal((await api('listRequests', { token: phone })).success, true); // 名前だけの変更ではログアウトされない
  await api('updateUser', { token: admin, targetUserId: 'yamada', newUserName: '山田 太郎', newPasswordHash: sha('new') });
  assert.equal((await api('listRequests', { token: phone })).code, 'unauthorized');
  const l = await api('login', { orgId: org.orgCode, userId: 'yamada', passwordHash: sha('new'), client: 'mobile' });
  assert.equal(l.userName, '山田 太郎');
  await api('deleteUser', { token: admin, targetUserId: 'yamada' });
  assert.equal((await api('listRequests', { token: l.token })).code, 'unauthorized');
});

test('登録フォームと設定', async () => {
  const reg = (id, code) => api('selfRegister', { orgId: org.orgCode, registrationCode: code, userId: id, passwordHash: sha('p') });
  assert.match((await reg('self', '')).message, /停止中/);
  await api('setRegistrationCode', { token: admin, registrationCode: 'aikotoba' });
  assert.equal((await reg('self', 'x')).success, false);
  assert.equal((await reg('self', 'aikotoba')).success, true);
  assert.match((await reg('self', 'aikotoba')).message, /既に使われて/);
  for (const m of [1, -1, 1.5, 241, '5']) assert.equal((await api('setAutoLock', { token: admin, autoLockMinutes: m })).success, false);
  assert.equal((await api('setAutoLock', { token: admin, autoLockMinutes: 0 })).success, true);
  const s = await api('getOrg', { token: admin });
  assert.deepEqual([s.autoLockMinutes, s.registrationCode, s.orgCode], [0, 'aikotoba', org.orgCode]);
});

test('不正な入力でもサーバーエラーにならない', async () => {
  const r = await fetch(`${BASE}/api`, { method: 'POST', body: 'null' });
  assert.equal(r.status, 400);
  for (const a of ['constructor', '__proto__', 'nope']) assert.match((await api(a)).message, /不正な/);
  for (const v of [1, {}, [], null]) {
    assert.doesNotMatch((await api('login', { orgId: v, userId: v, passwordHash: v })).message, /サーバーエラー/);
  }
});

// ---------- 複数の管理者・復旧・履歴 ----------

const signIn = (userId, pw, client = 'web', orgId = org.orgCode) => api('login', { orgId, userId, passwordHash: sha(pw), client }, newIp());
const createOrg = async (name, pw) => api('createOrg', { orgName: name, masterPasswordHash: sha(pw) }, newIp(), BASIC);

test('管理者に指定したユーザーは管理できるが、管理者の変更と重要な設定はできない', async () => {
  for (const id of ['kanri', 'kanri2', 'ippan']) await api('register', { token: admin, newUserId: id, newPasswordHash: sha('pw-' + id) });
  assert.equal((await signIn('kanri', 'pw-kanri')).success, false); // 指定前は管理画面に入れない
  for (const id of ['kanri', 'kanri2']) await api('updateUser', { token: admin, targetUserId: id, isAdmin: true });
  const k = await signIn('kanri', 'pw-kanri');
  assert.deepEqual([k.isAdmin, k.isMaster], [true, false]);
  const t = k.token;
  assert.equal((await api('register', { token: t, newUserId: 'byk', newPasswordHash: sha('x') })).success, true);
  assert.equal((await api('updateUser', { token: t, targetUserId: 'byk', newUserName: '編集' })).success, true);
  assert.equal((await api('listUsers', { token: t })).users.find((u) => u.userId === 'kanri').isAdmin, true);
  for (const [a, b] of [
    ['updateUser', { targetUserId: 'ippan', isAdmin: true }], ['updateUser', { targetUserId: 'kanri2', newPasswordHash: sha('x') }],
    ['deleteUser', { targetUserId: 'kanri2' }], ['setLogRetention', { logRetentionDays: 30 }],
    ['deleteOrg', { orgId: org.orgCode, confirmName: 'テスト事務所' }], ['issueRecoveryCode', { orgId: org.orgCode }],
  ]) assert.equal((await api(a, { token: t, ...b })).success, false, a);
  await api('updateUser', { token: admin, targetUserId: 'kanri', isAdmin: false });
  assert.equal((await api('listUsers', { token: t })).success, false); // 解除はログイン中でもすぐ効く
  const acts = (await api('getAudit', { token: admin, limit: 200 })).logs;
  assert.ok(acts.some((l) => l.userId === 'kanri' && l.action === 'user_add' && l.target === 'byk'));
  assert.ok(acts.some((l) => l.userId === 'MASTER' && l.action === 'admin_grant' && l.target === 'kanri'));
  assert.equal((await api('getAudit', { token: t })).success, false);
});

test('本人がパスワードを変えられ、管理者パスワードと取り違えない', async () => {
  const change = (userId, old, next) => api('changePassword', { orgId: org.orgCode, userId, passwordHash: sha(old), newPasswordHash: sha(next) }, newIp());
  const phone = (await signIn('ippan', 'pw-ippan', 'mobile')).token;
  assert.equal((await change('ippan', 'bad', 'new-pass')).success, false);
  assert.equal((await change('ippan', 'masterpass', 'new-pass')).success, false); // 他人のIDに管理者パスワード
  assert.equal((await change('ippan', 'pw-ippan', 'new-pass')).success, true);
  assert.equal((await api('listRequests', { token: phone })).code, 'unauthorized');
  assert.equal((await signIn('ippan', 'pw-ippan', 'mobile')).success, false);
  assert.equal((await signIn('ippan', 'new-pass', 'mobile')).success, true);
  assert.equal((await signIn('MASTER', 'masterpass')).success, true);
});

test('復旧コードは1回だけ使え、総当たりは制限される', async () => {
  const o = await createOrg('復旧テスト', 'first-pass');
  const old = await signIn('MASTER', 'first-pass', 'web', o.orgCode);
  const reset = (code, pw, ip = newIp()) => api('resetMaster', { orgId: o.orgCode, recoveryCode: code, newPasswordHash: sha(pw) }, ip);
  assert.equal((await api('resetMaster', { orgId: legacyId, recoveryCode: '', newPasswordHash: sha('x') })).success, false); // 未発行
  assert.match(o.recoveryCode, /^([A-HJ-NP-Z2-9]{4}-){4}[A-HJ-NP-Z2-9]{4}$/);
  const r = await reset(o.recoveryCode.toLowerCase().replaceAll('-', ' '), 'second-pass');
  assert.equal(r.success, true, r.message);
  assert.equal((await reset(o.recoveryCode, 'third-pass')).success, false);
  assert.equal((await api('getOrg', { token: old.token })).code, 'unauthorized');
  assert.equal((await signIn('MASTER', 'first-pass', 'web', o.orgCode)).success, false);
  assert.equal((await signIn('MASTER', 'second-pass', 'web', o.orgCode)).success, true);
  const issued = await api('issueRecoveryCode', { orgId: o.orgCode, passwordHash: sha('second-pass') });
  assert.equal((await reset(r.recoveryCode, 'x')).success, false); // 発行し直すと前のコードは無効
  const ip = newIp();
  for (let i = 0; i < 5; i++) await reset('AAAA', 'x', ip);
  assert.match((await reset(issued.recoveryCode, 'x', ip)).message, /試行回数/);
});

test('ログは期間と続きの位置で絞り込め、保存期間を過ぎた分だけ消える', async () => {
  const o = await createOrg('ログテスト', 'log-pass!');
  const t = (await signIn('MASTER', 'log-pass!', 'web', o.orgCode)).token;
  const days = (n) => new Date(Date.now() - n * 86400e3).toISOString();
  sql('insert into logs (org_id, user_id, action, created_at) values ' +
    [100, 50, 10, 1].map((n) => `('${o.orgId}', 'd${n}', 'login', '${days(n)}')`).join(','));
  const ids = async (q) => (await api('getLogs', { token: t, ...q })).logs.map((l) => l.userId).join();
  assert.equal(await ids({}), 'd1,d10,d50,d100');
  assert.equal(await ids({ from: days(60), to: days(5) }), 'd10,d50');
  assert.equal(await ids({ filterUserId: 'd10' }), 'd10');
  const page = (await api('getLogs', { token: t, limit: 2 })).logs;
  assert.equal(await ids({ limit: 2, before: page[1].id }), 'd50,d100');
  assert.equal((await api('getLogs', { token: t, from: 'x' })).success, false);

  const cleanup = async () => assert.equal((await fetch(`${BASE}/cdn-cgi/handler/scheduled`)).status, 200);
  await cleanup();
  assert.equal(await ids({}), 'd1,d10,d50,d100'); // 初期値は無期限
  for (const d of [1, 29, -1, 1.5, '30']) assert.equal((await api('setLogRetention', { token: t, logRetentionDays: d })).success, false);
  await api('setLogRetention', { token: t, logRetentionDays: 60 });
  const others = sql(`select count(*) n from logs where org_id <> '${o.orgId}'`)[0].n;
  await cleanup();
  assert.equal(await ids({}), 'd1,d10,d50');
  assert.equal(sql(`select count(*) n from logs where org_id <> '${o.orgId}'`)[0].n, others);
  assert.equal(sql("select count(*) n from approval_requests where request_id = 'old'")[0].n, 0);
});

test('組織の削除は、その組織のデータだけをすべて消す', async () => {
  const o = await createOrg('削除テスト', 'del-pass!');
  const t = (await signIn('MASTER', 'del-pass!', 'web', o.orgCode)).token;
  await api('register', { token: t, newUserId: 'a', newPasswordHash: sha('a') });
  await signIn('a', 'a', 'pc', o.orgCode);
  await api('requestApproval', { orgId: o.orgCode, userId: 'a' }, newIp());
  const total = () => sql('select (select count(*) from organizations) o, (select count(*) from users) u, (select count(*) from logs) l')[0];
  const before = total();
  const del = (pw, name) => api('deleteOrg', { orgId: o.orgCode, passwordHash: sha(pw), confirmName: name }, newIp());
  assert.equal((await del('del-pass!', '別の名前')).success, false);
  assert.equal((await del('bad', '削除テスト')).success, false);
  assert.equal((await del('del-pass!', '削除テスト')).success, true);
  for (const table of ['organizations', 'users', 'logs', 'audit_logs', 'sessions', 'approval_requests', 'totp']) {
    assert.equal(sql(`select count(*) n from ${table} where org_id = '${o.orgId}'`)[0].n, 0, table);
  }
  assert.deepEqual(total(), { o: before.o - 1, u: before.u - 1, l: before.l - 1 });
  assert.equal((await api('getOrg', { token: t })).code, 'unauthorized');
});

test('別の組織のデータには触れない', async () => {
  const o = await createOrg('隣の組織', 'next-pass');
  const t = (await signIn('MASTER', 'next-pass', 'web', o.orgCode)).token;
  await api('register', { token: admin, newUserId: 'mine', newUserName: '元の名前', newPasswordHash: sha('x') });
  assert.equal((await api('updateUser', { token: t, orgId: org.orgCode, targetUserId: 'mine', newUserName: '乗っ取り' })).success, false);
  assert.equal((await api('deleteUser', { token: t, orgId: org.orgCode, targetUserId: 'mine' })).success, false);
  assert.equal((await api('listUsers', { token: t, orgId: org.orgCode })).users.length, 0);
  assert.equal((await api('getLogs', { token: t, orgId: org.orgCode })).logs.length, 0);
  assert.equal((await api('getAudit', { token: t, orgId: org.orgCode })).logs.every((l) => l.userId === 'MASTER' && l.action === 'web_login'), true);
  assert.equal((await api('listUsers', { token: admin })).users.find((u) => u.userId === 'mine').userName, '元の名前');
});

test('運営者用の一覧は Basic 認証が必要で、利用者の情報を含まない', async () => {
  assert.equal((await api('listOrgs')).code, 'basic_auth');
  assert.equal((await api('listOrgs', { token: admin })).code, 'basic_auth');
  const { orgs } = await api('listOrgs', {}, undefined, BASIC);
  assert.ok(orgs.find((o) => o.orgCode === org.orgCode).users > 0);
  assert.deepEqual(Object.keys(orgs[0]).sort(), ['createdAt', 'lastUsedAt', 'orgCode', 'orgName', 'userLimit', 'users']);
});

// ---------- 2段階認証・契約人数 ----------

/** サーバーの実装とは別に、認証アプリの代わりをする */
function appCode(secret, shift = 0) {
  const bits = [...secret].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + shift));
  const mac = createHmac('sha1', Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)))).update(msg).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
}

test('2段階認証: 管理画面とスマホにはコードが必要で、同じコードは2回使えない', async () => {
  const o = await createOrg('2段階認証', 'totp-pass');
  const go = (totp, client = 'web', id = 'MASTER', pw = 'totp-pass', ip = newIp()) =>
    api('login', { orgId: o.orgCode, userId: id, passwordHash: sha(pw), client, totp }, ip);
  const t = (await go()).token, other = (await go()).token;
  assert.equal((await api('startTotp', { token: t, passwordHash: sha('bad') })).success, false);
  const { secret, uri } = await api('startTotp', { token: t, passwordHash: sha('totp-pass') });
  assert.match(uri, new RegExp(`secret=${secret}`));
  assert.equal((await go()).success, true); // コードを確かめるまでは有効にならない
  assert.equal((await api('enableTotp', { token: t, totp: '000000' })).success, false);
  // 先に作っておく。途中で30秒の区切りをまたいでも、どちらも有効なまま
  const code = appCode(secret), next = appCode(secret, 1);
  assert.equal((await api('enableTotp', { token: t, totp: code })).success, true);
  assert.equal((await api('getOrg', { token: other })).code, 'unauthorized'); // ほかの端末は入り直し
  assert.equal((await api('getOrg', { token: t })).hasTotp, true);
  assert.equal((await api('startTotp', { token: t, passwordHash: sha('totp-pass') })).success, false); // 上書きできない

  assert.equal((await go()).code, 'totp_required');
  assert.equal((await go('', 'mobile')).code, 'totp_required');
  assert.equal((await go(code)).code, 'totp_required'); // 使用済み
  assert.equal((await go(next)).success, true);
  assert.equal((await go(next)).success, false);
  // 重要な操作: ログイン中の本人ならコードは不要、パスワードだけでは不可
  const proof = { orgId: o.orgCode, passwordHash: sha('totp-pass') };
  assert.equal((await api('issueRecoveryCode', proof, newIp())).code, 'totp_required');
  assert.equal((await api('issueRecoveryCode', { ...proof, token: admin }, newIp())).code, 'totp_required'); // 別の組織のログイン
  const { recoveryCode } = await api('issueRecoveryCode', { ...proof, token: t }, newIp());
  assert.ok(recoveryCode);

  // 管理者ユーザー: PC はパスワードだけ、解除は組織の管理者ができる
  await api('register', { token: t, newUserId: 'sub', newPasswordHash: sha('sub') });
  await api('updateUser', { token: t, targetUserId: 'sub', isAdmin: true });
  const st = (await go('', 'web', 'sub', 'sub')).token;
  const s = await api('startTotp', { token: st, passwordHash: sha('sub') });
  await api('enableTotp', { token: st, totp: appCode(s.secret) });
  assert.equal((await go('', 'pc', 'sub', 'sub')).success, true);
  // PC の成功を挟んでも、コードの試行回数は戻らない
  let r;
  for (let i = 0; i < 11; i++) { r = await go('000000', 'web', 'sub', 'sub'); await go('', 'pc', 'sub', 'sub'); }
  assert.match(r.message, /試行回数/);
  assert.equal((await api('resetUserTotp', { token: st, targetUserId: 'sub' })).success, false);
  assert.equal((await api('resetUserTotp', { token: t, targetUserId: 'sub' })).success, true);
  assert.equal((await go('', 'web', 'sub', 'sub')).success, true);

  // 復旧コードで解除される
  assert.equal((await api('resetMaster', { orgId: o.orgCode, recoveryCode, newPasswordHash: sha('new-pass') }, newIp())).success, true);
  assert.equal((await go('', 'web', 'MASTER', 'new-pass')).success, true);
});

test('契約人数の上限は、同時に登録しても超えず、運営者だけが変えられる', async () => {
  const o = await createOrg('人数テスト', 'limit-pass');
  const t = (await signIn('MASTER', 'limit-pass', 'web', o.orgCode)).token;
  const add = (id) => api('register', { token: t, newUserId: id, newPasswordHash: sha('x') });
  assert.equal((await api('setUserLimit', { token: t, orgId: o.orgCode, userLimit: 99 })).code, 'basic_auth');
  const set = (n) => api('setUserLimit', { orgId: o.orgCode, userLimit: n }, undefined, BASIC);
  for (const n of [-1, 1.5, '3']) assert.equal((await set(n)).success, false);
  assert.equal((await set(3)).success, true);
  const rs = await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map(add));
  assert.equal(rs.filter((r) => r.success).length, 3);
  assert.equal(rs.filter((r) => r.code === 'user_limit').length, 3);
  assert.equal((await api('listUsers', { token: t })).users.length, 3);
  const used = (await api('listUsers', { token: t })).users[0].userId;
  assert.equal((await add(used)).code, 'duplicate');
  assert.equal((await api('getOrg', { token: t })).userLimit, 3);
  await set(null);
  assert.equal((await add('g')).success, true);
});

test('緊急解除コード: PC に配るのはハッシュだけで、使った記録は1回だけ残る', async () => {
  const o = await createOrg('緊急テスト', 'em-pass');
  const t = (await signIn('MASTER', 'em-pass', 'web', o.orgCode)).token;
  await api('register', { token: t, newUserId: 'sub', newPasswordHash: sha('sub') });
  await api('updateUser', { token: t, targetUserId: 'sub', isAdmin: true });
  const st = (await signIn('sub', 'sub', 'web', o.orgCode)).token;
  const info = async () => (await api('orgInfo', { orgId: o.orgCode })).emergencyHash;
  const issue = () => api('issueEmergencyCode', { orgId: o.orgCode, token: t, passwordHash: sha('em-pass') });
  assert.equal(await info(), null);
  assert.equal((await api('issueEmergencyCode', { orgId: o.orgCode, token: t })).success, false); // パスワードが必要
  assert.equal((await api('issueEmergencyCode', { orgId: o.orgCode, userId: 'sub', passwordHash: sha('sub') })).success, false);

  const { emergencyCode } = await issue();
  assert.match(emergencyCode, /^([A-HJ-NP-Z2-9]{4}-){3}[A-HJ-NP-Z2-9]{4}$/);
  const raw = emergencyCode.replaceAll('-', '');
  assert.equal(await info(), sha(raw));

  const rows = async () => (await api('getLogs', { token: t })).logs;
  const start = Date.now() - 3_600_000, end = start + 60_000;
  const report = (code, id, x = {}) => api('reportEmergency', {
    orgId: o.orgCode, reportToken: sha(`report:${code}`), reportId: sha(id), deviceName: 'PC-1', startedAt: start, endedAt: end, ...x,
  });
  assert.equal((await report('WRONG', '1')).code, 'invalid');
  assert.equal((await api('reportEmergency', { orgId: o.orgCode, reportToken: sha(raw), reportId: sha('1') })).code, 'invalid'); // 配ったハッシュでは送れない
  assert.equal((await report(raw, '1')).success, true);
  assert.equal((await report(raw, '1')).success, true);
  const logs = await rows();
  assert.deepEqual(logs.map((l) => l.action), ['logout', 'login(emergency)']);
  assert.equal(logs[1].userName, '緊急解除（PC-1）');
  assert.equal(logs[1].timestamp, new Date(start).toISOString());
  assert.equal((await api('getOrg', { token: t })).emergencyUsedAt, new Date(start).toISOString());

  // 発行し直しても、前のコードで使った記録は受け取る。今のコードが使われた印にはしない
  const again = (await issue()).emergencyCode.replaceAll('-', '');
  assert.equal(await info(), sha(again));
  assert.equal((await report(raw, '2', { startedAt: Date.now() + 9e6, endedAt: undefined })).success, true);
  const last = (await rows())[0];
  assert.equal(last.action, 'login(emergency)');
  assert.ok(new Date(last.timestamp) <= new Date()); // 進んだ時計は直す
  assert.equal((await api('getOrg', { token: t })).emergencyUsedAt, null);

  assert.equal((await api('disableEmergencyCode', { token: st })).success, false);
  assert.equal((await api('disableEmergencyCode', { token: t })).success, true);
  assert.equal(await info(), null);
  assert.equal((await api('deleteOrg', { orgId: o.orgCode, token: t, passwordHash: sha('em-pass'), confirmName: '緊急テスト' })).success, true);
  assert.equal(sql(`select count(*) n from emergency_codes where org_id = '${o.orgId}'`)[0].n, 0);
});
