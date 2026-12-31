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
  for (const p of ['/', '/index.html', '/console/app.js', '/register/', '/REGISTER', '//register']) {
    assert.equal((await fetch(BASE + p, { redirect: 'manual' })).status, 401, p);
  }
  for (const p of ['/register?org=X', '/register.html?org=X', '/styles.css', '/console/register.js', '/console/sha256.js']) {
    assert.equal((await fetch(BASE + p)).status, 200, p);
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
