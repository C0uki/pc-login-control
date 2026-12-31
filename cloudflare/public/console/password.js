"use strict";
/*
 * パスワードの変更（/password?org=<組織コード>）。利用者本人が使う
 *   public/console/password.js は本ファイルから `npm run build:console` で生成します。
 */
(() => {
    const $ = (id) => document.getElementById(id);
    const inp = (id) => $(id);
    const fail = (m) => { $('msg').textContent = m; $('msg').classList.toggle('hidden', !m); };
    async function submit(e) {
        e.preventDefault();
        const btn = $('submitBtn');
        if (btn.disabled)
            return;
        if (!inp('org').value.trim()) {
            fail('組織コードを入力してください。');
            return;
        }
        if (!inp('userId').value.trim()) {
            fail('ユーザーIDを入力してください。');
            return;
        }
        if (!inp('oldPw').value) {
            fail('今のパスワードを入力してください。');
            return;
        }
        if (inp('pw').value.length < 8) {
            fail('新しいパスワードは8文字以上にしてください。');
            return;
        }
        if (inp('pw').value !== inp('pw2').value) {
            fail('確認用のパスワードが一致しません。');
            return;
        }
        fail('');
        btn.disabled = true;
        try {
            const res = await fetch('/api', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'changePassword', orgId: inp('org').value, userId: inp('userId').value,
                    passwordHash: sha256(inp('oldPw').value), newPasswordHash: sha256(inp('pw').value), totp: inp('totp').value,
                }),
            });
            const r = await res.json();
            if (r.code === 'totp_required')
                $('totpField').classList.remove('hidden');
            if (!r.success) {
                fail(r.message);
                return;
            }
            $('form').reset();
            $('form').classList.add('hidden');
            $('done').classList.remove('hidden');
        }
        catch {
            fail('サーバーに接続できません。ネットワークを確認してください。');
        }
        finally {
            btn.disabled = false;
        }
    }
    document.addEventListener('DOMContentLoaded', () => {
        inp('org').value = new URLSearchParams(location.search).get('org') || '';
        $('form').addEventListener('submit', (e) => void submit(e));
    });
})();
