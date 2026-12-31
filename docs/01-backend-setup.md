# ① サーバーの準備（システム提供者）

Cloudflare のアカウントと Node.js 22 以上が必要です。

## 今の環境を更新する場合

`cloudflare/` で、**この順番**に実行します。

```bash
npm ci
npm test

# 1. 念のためバックアップ（パスワードの情報を含むので、リポジトリの外に置く）
npx wrangler d1 export DB --remote --output ../../pclc-backup.sql

# 2. DBを更新（列とテーブルの追加だけ。既存の組織には組織コードが発行される）
npm run migrate

# 3. 公開
npm run deploy
```

- DBの更新だけなら、公開中の旧版はそのまま動きます。
- 公開後にログインした人のパスワードは、新しい形式に置き換わります。その後に旧版の Worker へ戻すと、**その人は旧版でログインできなくなります**。
- 旧版のPCアプリからは、利用終了が記録されなくなります。新しいアプリに入れ替えてください。

## 新しく作る場合

1. DBを作り、表示された `database_id` を `wrangler.jsonc` に書く。`routes` のドメインも自分のものに変える

   ```bash
   npx wrangler login
   npx wrangler d1 create pc-login-control
   ```

2. `npm run migrate` と `npm run deploy` を実行する
3. 管理コンソールの Basic 認証を設定する（未設定の間は誰も開けません）

   ```bash
   npx wrangler secret put BASIC_USER
   npx wrangler secret put BASIC_PASS
   npx wrangler secret put SIGNUP_CODE   # 任意。組織を作成できる人を制限する
   ```

4. `react-native/packages/core/src/config.ts` の `API_URL` を自分のドメインに変える

## 確認

管理コンソールを開き、赤いエラーが出ずにログイン画面が表示されれば完了です。

| 症状 | 対処 |
|---|---|
| 「データベースの準備ができていません」 | `npm run migrate` を実行する |
| Basic 認証を通れない | `BASIC_USER` / `BASIC_PASS` を設定し直す |
| ログインのときだけサーバーエラーになる | Workers のログを確認する。`exceededCpu` なら、パスワード処理が無料プランのCPU時間（10ms）を超えている。有料プランへの変更を検討する |

次 → [② アプリのビルド](02-build-clients.md)
