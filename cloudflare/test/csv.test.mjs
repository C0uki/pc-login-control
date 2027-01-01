// CSV の読み書きと検査（画面で使う生成済みの JS をそのまま試す）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const src = readFileSync(new URL('../public/console/csv.js', import.meta.url), 'utf8');
const csv = runInNewContext(`${src};({ decodeCsv, parseCsv, toCsv, planImport, randomPassword })`, { TextDecoder, Uint8Array, crypto });
const plain = (v) => JSON.parse(JSON.stringify(v));
const plan = (text, known = []) => plain(csv.planImport(text, new Set(known)));

test('引用符・改行・BOM・タブ区切りを読める', () => {
  const rows = plain(csv.parseCsv('\uFEFFid,name\r\na,"山田, ""太郎"""\r\n\r\nb,"2\n行"\nc,x'));
  assert.deepEqual(rows.map((r) => r.cells), [['id', 'name'], ['a', '山田, "太郎"'], ['b', '2\n行'], ['c', 'x']]);
  assert.deepEqual(rows.map((r) => r.line), [1, 2, 4, 6]);
  assert.deepEqual(plain(csv.parseCsv('id\tname\na\tb'))[1].cells, ['a', 'b']);
  assert.throws(() => csv.parseCsv('id\n"a'), /引用符/);
});

test('Excel の Shift_JIS を読める', () => {
  const sjis = Uint8Array.from([0x8e, 0x52, 0x93, 0x63]); // 山田
  assert.equal(csv.decodeCsv(sjis.buffer), '山田');
  assert.equal(csv.decodeCsv(new TextEncoder().encode('山田').buffer), '山田');
});

test('登録する行・登録済み・エラーに分ける', () => {
  const p = plan('氏名,ユーザー ID,パスワード\n山田, yamada ,\n鈴木,suzuki,abc12345\n佐藤,old,\n重複,yamada,\n短い,s,abc\n管理,master,\n名無し,,\n', ['old']);
  assert.deepEqual(p.ready.map((r) => [r.userId, r.userName, r.password]), [['yamada', '山田', ''], ['suzuki', '鈴木', 'abc12345']]);
  assert.deepEqual(p.existing, ['old']);
  assert.deepEqual(p.errors.map((e) => e.slice(0, 1)), ['5', '6', '7', '8']);
  assert.throws(() => plan('yamada,山田'), /見出し/);
  assert.throws(() => plan(''), /空/);
  assert.throws(() => plan('id\n' + Array.from({ length: 1001 }, (_, i) => 'u' + i).join('\n')), /1000人/);
});

test('書き出した値は式にならず、取り込むと元に戻る', () => {
  const out = csv.toCsv([['id', '名前'], ['-x', '=1+1'], ['a', 'b,"c"']]);
  assert.match(out, /\r\n'-x,'=1\+1\r\n/);
  assert.deepEqual(plan(out).ready.map((r) => [r.userId, r.userName]), [['-x', '=1+1'], ['a', 'b,"c"']]);
});

test('自動パスワードは12文字で、紛らわしい文字を含まない', () => {
  const all = Array.from({ length: 500 }, () => csv.randomPassword());
  for (const p of all) assert.match(p, /^[a-hjkmnp-z2-9]{12}$/);
  assert.equal(new Set(all).size, 500);
});
