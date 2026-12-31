# API と管理コンソール（Cloudflare Workers + D1）

| 場所 | 内容 |
|---|---|
| `src/` | API（`POST /api`）と Basic 認証 |
| `migrations/` | D1 のスキーマ。変更するときは新しい番号のファイルを追加する |
| `console/*.ts` | 画面のスクリプト。`npm run build:console` で `public/console/*.js` を生成する |
| `public/` | 配信する静的ファイル（管理コンソール、登録フォーム） |
| `test/` | ローカルの Worker と D1 を使う API テスト |

```bash
npm ci
npm test            # 一時的なローカルDBを使う。本番には接続しない
npm run typecheck
npm run migrate:local && npm run dev   # .dev.vars に BASIC_USER / BASIC_PASS が必要
```

本番への反映は [サーバーの準備](../docs/01-backend-setup.md) を参照してください。

## セキュリティの要点

- 管理コンソールは Basic 認証と管理者パスワードで守ります。登録フォーム（`/register`）と `/api` は Basic 認証の対象外です。
- パスワードは PBKDF2（ソルト付き）で保存します。旧形式の値は、次に認証が成功したときに置き換わります。
- ログイン、組織コード、登録コード、承認依頼、組織作成には回数制限があります。
- ログイン後はトークンで認証します。有効期間は Web が12時間、スマホが90日です。パスワードの再設定やユーザーの削除で、そのユーザーのスマホのトークンは無効になります。
