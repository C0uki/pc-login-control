"use strict";
/*
 * QRコード（2段階認証の設定用）。バージョン6・誤り訂正L・バイトモード・マスク0に固定した最小の実装
 *   public/console/qr.js は本ファイルから `npm run build:console` で生成します。
 */
const QR_MAX_BYTES = 134;
/** true = 黒。入りきらない場合は null */
function qrMatrix(text) {
    const SIZE = 41, DATA = 136, EC = 18, BLOCKS = 2;
    const bytes = new TextEncoder().encode(text);
    if (bytes.length > QR_MAX_BYTES)
        return null;
    // データ: モード(4) + 長さ(8) + 本文 + 終端(4) + 埋め草
    const data = [0x40 | (bytes.length >> 4)];
    let carry = bytes.length & 15;
    bytes.forEach((b) => { data.push((carry << 4) | (b >> 4)); carry = b & 15; });
    data.push(carry << 4);
    for (let pad = 0xec; data.length < DATA; pad ^= 0xec ^ 0x11)
        data.push(pad);
    // リード・ソロモン符号（GF(256), 0x11d）
    const mul = (a, b) => {
        let r = 0;
        for (; b; b >>= 1, a = (a << 1) ^ (a & 128 ? 0x11d : 0))
            if (b & 1)
                r ^= a;
        return r;
    };
    let gen = [1];
    for (let i = 0, root = 1; i < EC; i++, root = mul(root, 2)) {
        const next = [...gen, 0];
        gen.forEach((g, j) => { next[j + 1] ^= mul(g, root); });
        gen = next;
    }
    const blocks = Array.from({ length: BLOCKS }, (_, i) => data.slice((i * DATA) / BLOCKS, ((i + 1) * DATA) / BLOCKS));
    const ecc = blocks.map((block) => {
        const rem = [...block, ...new Array(EC).fill(0)];
        block.forEach((_, i) => { const f = rem[i]; gen.forEach((g, j) => { rem[i + j] ^= mul(g, f); }); });
        return rem.slice(block.length);
    });
    const words = [];
    for (const part of [blocks, ecc])
        part[0].forEach((_, i) => part.forEach((b) => words.push(b[i])));
    // 固定の模様
    const m = Array.from({ length: SIZE }, () => new Array(SIZE).fill(null));
    const square = (cy, cx, r, dark) => {
        for (let y = -r; y <= r; y++)
            for (let x = -r; x <= r; x++) {
                if (m[cy + y] && m[cy + y][cx + x] !== undefined)
                    m[cy + y][cx + x] = dark(Math.max(Math.abs(y), Math.abs(x)));
            }
    };
    for (const [y, x] of [[3, 3], [3, SIZE - 4], [SIZE - 4, 3]])
        square(y, x, 4, (d) => d !== 2 && d !== 4);
    square(34, 34, 2, (d) => d !== 1);
    for (let i = 8; i < SIZE - 8; i++)
        m[6][i] = m[i][6] = i % 2 === 0;
    // 形式情報（L・マスク0 = 111011111000100）
    const FORMAT = 0b111011111000100;
    for (let i = 0; i < 15; i++) {
        const bit = ((FORMAT >> i) & 1) === 1;
        m[i < 6 ? i : i < 8 ? i + 1 : SIZE - 15 + i][8] = bit;
        m[8][i < 8 ? SIZE - 1 - i : i < 9 ? 7 : 14 - i] = bit;
    }
    m[SIZE - 8][8] = true;
    // データを右下から2列ずつ、上下に折り返しながら置く
    let n = 0;
    for (let right = SIZE - 1, up = true; right > 0; right -= 2, up = !up) {
        if (right === 6)
            right--;
        for (let k = 0; k < SIZE; k++) {
            const y = up ? SIZE - 1 - k : k;
            for (const x of [right, right - 1]) {
                if (m[y][x] !== null)
                    continue;
                const bit = n < words.length * 8 && ((words[n >> 3] >> (7 - (n & 7))) & 1) === 1;
                n++;
                m[y][x] = bit !== ((y + x) % 2 === 0);
            }
        }
    }
    return m;
}
function drawQr(canvas, text) {
    const m = qrMatrix(text);
    if (!m)
        return false;
    const SCALE = 5, QUIET = 4;
    canvas.width = canvas.height = (m.length + QUIET * 2) * SCALE;
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = '#000';
    m.forEach((row, y) => row.forEach((dark, x) => {
        if (dark)
            g.fillRect((x + QUIET) * SCALE, (y + QUIET) * SCALE, SCALE, SCALE);
    }));
    return true;
}
