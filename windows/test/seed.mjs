// 手元のサーバーに、テスト用の組織とユーザーを作る（本番には使わない）
//   node seed.mjs create     → 組織コードと管理者のトークンを JSON で出力
//   node seed.mjs logs TOKEN → 利用ログの action を古い順に出力（users なら userId）
import { createHash } from 'node:crypto';

const API = process.env.PCLC_API_URL;
if (!/^http:\/\/(localhost|127\.0\.0\.1):/.test(API ?? '')) throw new Error('PCLC_API_URL に手元のサーバーを指定してください');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const call = async (action, body = {}) => {
  const headers = { Authorization: `Basic ${btoa('u:p')}` };
  const r = await (await fetch(API, { method: 'POST', headers, body: JSON.stringify({ action, ...body }) })).json();
  if (!r.success) throw new Error(`${action}: ${r.message}`);
  return r;
};

const [command, token] = process.argv.slice(2);
if (command === 'logs') {
  const { logs } = await call('getLogs', { token });
  console.log(logs.map((l) => l.action).reverse().join(','));
} else if (command === 'users') {
  const { logs } = await call('getLogs', { token });
  console.log(JSON.stringify(logs.map((l) => l.userId).reverse()));
} else {
  const { orgCode } = await call('createOrg', { orgName: 'テスト商事', masterPasswordHash: sha('master-pass') });
  const admin = await call('login', { client: 'web', orgId: orgCode, passwordHash: sha('master-pass') });
  await call('register', { token: admin.token, newUserId: 'taro', newUserName: '山田 太郎', newPasswordHash: sha('taro-pass') });
  await call('register', { token: admin.token, newUserId: 'たろ', newUserName: '日本語 太郎', newPasswordHash: sha('taro-pass') });
  await call('setAutoLock', { token: admin.token, autoLockMinutes: 2 });
  const { emergencyCode } = await call('issueEmergencyCode', { orgId: orgCode, passwordHash: sha('master-pass') });
  console.log(JSON.stringify({ orgCode, token: admin.token, emergencyCode }));
}
