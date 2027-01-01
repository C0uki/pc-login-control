// =====================================================
// 2段階認証（TOTP / RFC 6238: SHA-1・30秒・6桁）
// =====================================================

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** 160ビットの秘密鍵（Base32 で32文字） */
export const newSecret = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => B32[b & 31]).join('');

function base32Decode(s: string): Uint8Array {
  const out: number[] = [];
  let bits = 0, value = 0;
  for (const ch of s) {
    value = ((value << 5) | B32.indexOf(ch)) & 0xfff;
    bits += 5;
    if (bits >= 8) { bits -= 8; out.push((value >> bits) & 0xff); }
  }
  return Uint8Array.from(out);
}

export async function totpAt(secret: string, step: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', base32Decode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const msg = new DataView(new ArrayBuffer(8));
  msg.setBigUint64(0, BigInt(step));
  const mac = new DataView(await crypto.subtle.sign('HMAC', key, msg.buffer));
  const at = mac.getUint8(19) & 15;
  return String((mac.getUint32(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** 端末の時計のずれを前後30秒まで許す。合っていれば、その時間枠の番号を返す */
export async function matchStep(secret: string, code: string, now = Date.now()): Promise<number | null> {
  const step = Math.floor(now / 30_000);
  let found: number | null = null;
  for (const s of [step - 1, step, step + 1]) if ((await totpAt(secret, s)) === code) found = s;
  return found;
}
