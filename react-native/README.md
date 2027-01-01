# PC Login Control — スマホ承認アプリ

- **`mobile`** … スマホから PC のログインを承認し、利用ログを見るアプリ（React Native / iOS・Android）
- **`packages/core`** … API クライアントと型（TypeScript）
- API は [`../cloudflare/`](../cloudflare/)、PCアプリは [`../windows/`](../windows/)

---

## 0. 前提

| 対象 | 必要なもの |
|------|-----------|
| 共通 | Node.js 18+ / npm 9+（workspaces 対応） |
| mobile | Android Studio（Android）・Xcode + CocoaPods（iOS / macOS） |

> Linux 環境では JS/TS の編集・型チェックまで可能ですが、
> ネイティブビルド（iOS）は Mac 上で行ってください。

---

## 1. 依存関係のインストール

```bash
cd react-native
npm install          # workspaces 一括インストール
```

## 2. 接続先

接続先は `packages/core/src/config.ts` の `API_URL` です。
組織コードはアプリの初回起動時に入力し、端末に保存されます。

型チェックだけ先に確認する場合:

```bash
npm run typecheck
```

---

## 3. mobile（iOS / Android 承認アプリ）

このフォルダも JS/TS ソースのみです。ネイティブ（`android/` `ios/`）は
同一 RN バージョンで生成して取り込みます。

```bash
cd react-native/mobile

# 同じRNバージョンで雛形を生成し、android/ ios/ を取り込む
npx @react-native-community/cli@0.76.5 init PCLoginMobile \
    --version 0.76.5 --skip-install --directory .tmp-native
cp -R .tmp-native/android ./android
cp -R .tmp-native/ios ./ios
rm -rf .tmp-native
# ※ app.json の name（PCLoginMobile）と生成物の名前を合わせてください

# iOS の場合は Pods
cd ios && pod install && cd ..
```

起動:

```bash
npm start                  # Metro
npm run android            # Android 実行
npm run ios                # iOS 実行（macOS）
```

---

## 4. 動作の流れ

- **スマホ承認**: PCとスマホの両方に2桁の確認番号を表示。依頼は2分で期限切れになり、同じ人への依頼は最新の1件だけ有効

---

## ディレクトリ構成

```
react-native/
├── package.json                # workspaces ルート
├── packages/core/              # 共通TS（API / crypto / types）
│   └── src/{api,crypto,types,config,index}.ts
└── mobile/                     # RN モバイル（承認アプリ）
    ├── src/{App,theme}.tsx
    ├── src/context/AuthContext.tsx
    └── src/screens/{Login,Main,Approvals,Logs}Screen.tsx
```
