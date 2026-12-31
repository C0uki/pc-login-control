// ローカルの Worker + D1 を一時フォルダーで起動して API を通しで確認する（本番には接続しません）
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
  for (const p of ['/', '/index.html', '/console/app.js', '/register/', '/REGISTER', '//register', '/operator', '/operator.html', '/console/operator.js', '/console/csv.js']) {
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
  for (const table of ['organizations', 'users', 'logs', 'audit_logs', 'sessions', 'approval_requests']) {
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
  assert.deepEqual(Object.keys(orgs[0]).sort(), ['createdAt', 'lastUsedAt', 'orgCode', 'orgName', 'users']);
});
