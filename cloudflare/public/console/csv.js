"use strict";
/*
 * CSV の読み書きと、ユーザー一覧の検査（管理コンソール用）
 *   public/console/csv.js は本ファイルから `npm run build:console` で生成します。
 */
const MAX_IMPORT_ROWS = 1000;
const MIN_PASSWORD = 8;
/** Excel が作る Shift_JIS の CSV も読めるようにする */
function decodeCsv(bytes) {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    }
    catch { /* UTF-8 ではない */ }
    return new TextDecoder('shift_jis').decode(bytes);
}
/** 引用符・引用符内の改行・タブ区切りに対応。各行に、ファイル上の行番号を付ける */
function parseCsv(source) {
    const src = source.replace(/^\uFEFF/, '');
    const head = src.split(/\r?\n/, 1)[0];
    const sep = !head.includes(',') && head.includes('\t') ? '\t' : ',';
    const rows = [];
    let cells = [], cell = '', quoted = false, line = 1, start = 1;
    const endRow = () => {
        cells.push(cell);
        if (cells.some((c) => c.trim()))
            rows.push({ line: start, cells });
        cells = [];
        cell = '';
    };
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (ch === '\n')
            line++;
        if (quoted) {
            if (ch !== '"')
                cell += ch;
            else if (src[i + 1] === '"') {
                cell += '"';
                i++;
            }
            else
                quoted = false;
        }
        else if (ch === '"' && !cell)
            quoted = true;
        else if (ch === sep) {
            cells.push(cell);
            cell = '';
        }
        else if (ch === '\n') {
            endRow();
            start = line;
        }
        else if (ch !== '\r')
            cell += ch;
    }
    if (quoted)
        throw new Error('CSVの引用符（"）が閉じられていません。');
    endRow();
    return rows;
}
/** Excel で開いたときに式として実行されないよう、先頭が = + - @ などの値には ' を付ける */
function toCsv(rows) {
    const cell = (v) => {
        const s = /^[=+\-@\t\r]/.test(v) ? "'" + v : v;
        return /[",\r\n]/.test(s) || s !== s.trim() ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    return '\uFEFF' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}
const HEADERS = {
    userId: ['ユーザーid', 'ユーザid', 'id', 'userid', 'ログインid'],
    userName: ['名前', '氏名', 'name', 'username'],
    password: ['パスワード', '初期パスワード', 'password'],
};
/** 登録できる行・登録済みの行・エラーに分ける。サーバーには何も送らない */
function planImport(source, registered) {
    const rows = parseCsv(source);
    if (!rows.length)
        throw new Error('CSVが空です。');
    const head = rows[0].cells.map((c) => c.normalize('NFKC').toLowerCase().replace(/[\s_-]/g, ''));
    const col = (k) => head.findIndex((h) => HEADERS[k].includes(h));
    const cId = col('userId'), cName = col('userName'), cPw = col('password');
    if (cId < 0)
        throw new Error('1行目に「ユーザーID」の見出しがありません。ひな形を参考にしてください。');
    if (rows.length - 1 > MAX_IMPORT_ROWS)
        throw new Error('一度に取り込めるのは' + MAX_IMPORT_ROWS + '人までです。ファイルを分けてください。');
    const plan = { ready: [], existing: [], errors: [] };
    const seen = new Set();
    for (const { line, cells } of rows.slice(1)) {
        const get = (i) => (i < 0 ? '' : cells[i] || '').replace(/^'(?=[=+\-@])/, '');
        const userId = get(cId).trim(), userName = get(cName).trim();
        const password = get(cPw).trim() ? get(cPw) : '';
        const bad = (m) => { plan.errors.push(line + '行目: ' + m); };
        if (!userId)
            bad('ユーザーIDがありません');
        else if (userId.length > 64)
            bad('ユーザーIDは64文字以内にしてください');
        else if (userId.toUpperCase() === 'MASTER')
            bad('「' + userId + '」は使えないIDです');
        else if (seen.has(userId))
            bad('「' + userId + '」がファイルの中で重複しています');
        else if (userName.length > 100)
            bad('名前は100文字以内にしてください');
        else if (password && password.length < MIN_PASSWORD)
            bad('パスワードは' + MIN_PASSWORD + '文字以上にしてください');
        else if (registered.has(userId))
            plan.existing.push(userId);
        else
            plan.ready.push({ line, userId, userName, password });
        seen.add(userId);
    }
    return plan;
}
/** 読み間違えやすい文字（i l o 0 1）を除いた12文字 */
function randomPassword() {
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    let out = '';
    while (out.length < 12) {
        for (const b of crypto.getRandomValues(new Uint8Array(16))) {
            if (b < 248 && out.length < 12)
                out += chars[b % 31]; // 248 = 31 * 8。偏りを出さない
        }
    }
    return out;
}
function downloadCsv(name, rows) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([toCsv(rows)], { type: 'text/csv' }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
