# PC Login Control — React Native 版

Electron 版を **React Native** で再構築したモノレポです。

- **`pc-windows`** … React Native for Windows 製のキオスク・ログインクライアント（Electron 版の移植）
- **`mobile`** … React Native (iOS / Android) 製のモバイル承認アプリ（スマホから PC ログインを承認 / ログ閲覧）
- **`packages/core`** … 両アプリ共通の TypeScript（API クライアント / SHA-256 / 型）
- API は [`../cloudflare/`](../cloudflare/)（Cloudflare Workers + D1）

---

## 0. 前提

| 対象 | 必要なもの |
|------|-----------|
| 共通 | Node.js 18+ / npm 9+（workspaces 対応） |
| pc-windows | Windows 10/11・Visual Studio 2022（C++/UWP・.NET デスクトップ）・[RNW 開発環境](https://microsoft.github.io/react-native-windows/docs/rnw-dependencies) |
| mobile | Android Studio（Android）・Xcode + CocoaPods（iOS / macOS） |

> Linux 環境では JS/TS の編集・型チェックまで可能ですが、
> ネイティブビルド（Windows / iOS）は各 OS 上で行ってください。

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

## 3. pc-windows（Windows キオスク）

このフォルダは JS/TS ソースのみを含みます。ネイティブ（`windows/`）は
以下で生成します。

```bash
cd react-native/pc-windows

# windows/ ネイティブプロジェクトを生成（C#）
npx react-native-windows-init --overwrite --language cs

# ネイティブモジュール KioskModule.cs を組み込む
#   windows-native/KioskModule.cs → windows/PCLoginControl/ へコピー
#   詳細は windows-native/README.md を参照
```

起動:

```bash
npm run windows            # デバッグ実行
npm run windows:release    # リリース（x64）
```

キオスク挙動・管理者権限マニフェスト・キーボードフックの組み込みは
[`windows-native/README.md`](pc-windows/windows-native/README.md) を参照してください。

---

## 4. mobile（iOS / Android 承認アプリ）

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

## 5. 動作の流れ

- **PC**: 組織コードの入力（初回だけ）→ ロック画面 → 利用中 → 「利用を終了する」または無操作で自動ロック
- **スマホ承認**: PCとスマホの両方に2桁の確認番号を表示。依頼は2分で期限切れになり、同じ人への依頼は最新の1件だけ有効
- **組織の変更**: PCでは、今の組織の管理者パスワードが必要

---

## ディレクトリ構成

```
react-native/
├── package.json                # workspaces ルート
├── packages/core/              # 共通TS（API / crypto / types）
│   └── src/{api,crypto,types,config,index}.ts
├── pc-windows/                 # RN for Windows（キオスク）
│   ├── src/{App,ui}.tsx, theme.ts
│   ├── src/screens/{Setup,Login,Session}Screen.tsx
│   ├── src/lib/{approval,useAutoLock}.ts
│   ├── src/native/KioskModule.ts
│   └── windows-native/KioskModule.cs   # C# ネイティブモジュール
└── mobile/                     # RN モバイル（承認アプリ）
    ├── src/{App,theme}.tsx
    ├── src/context/AuthContext.tsx
    └── src/screens/{Login,Main,Approvals,Logs}Screen.tsx
```
