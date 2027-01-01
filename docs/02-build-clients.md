# ② PC / スマホアプリのビルド手順

バックエンド（[①](01-backend-setup.md)）が動いたら、クライアントアプリを用意します。

- **PCアプリ**（Rust）→ GitHub Actions が組み立てます。手元のビルドは不要です
- **スマホ承認アプリ**（React Native）→ Android は Windows/Mac/Linux、iOS は Mac が必要

組織コードはアプリの初回起動時に入力するため、**組織ごとのビルドは不要**です。

---

## 1. PCアプリ（Windows 10 / 11）

1. GitHub の Actions →「Windows app」→ 成功した実行 →「Artifacts」から `PCLoginControl-test` をダウンロードして展開する
2. `pc-login-control.exe` を起動し、組織コードを入力する

今あるのは**テスト版**だけです。Ctrl+Alt+Shift+Q で終了でき、自動起動は登録しません。
開発の手順と制限は [`windows/README.md`](../windows/README.md) を参照してください。

---

## 2. スマホアプリの準備: 依存のインストール

```bash
cd react-native
npm install
```

接続先を変える場合だけ、`packages/core/src/config.ts` の `API_URL` を編集します。

---

## 3. スマホ承認アプリ（Android）

### 前提
- Android Studio（SDK / エミュレータ or 実機）

### 手順
```bash
cd react-native/mobile

# 初回のみ: android/ ios/ を同じRNバージョンで生成して取り込む
npx @react-native-community/cli@0.76.5 init PCLoginMobile \
    --version 0.76.5 --skip-install --directory .tmp-native
cp -R .tmp-native/android ./android
rm -rf .tmp-native

npm start                  # Metro（別ターミナル）
npm run android            # 実行（エミュレータ or USB接続の実機）
```

### リリース APK（配布用）
```bash
cd android && ./gradlew assembleRelease
# 生成物: android/app/build/outputs/apk/release/app-release.apk
```

---

## 4. スマホ承認アプリ（iOS・Mac のみ）

```bash
cd react-native/mobile
# android/ios を生成（上記と同様に init → ios をコピー）
cd ios && pod install && cd ..
npm run ios                # シミュレータ実行
```

実機配布は Xcode で署名（Apple Developer アカウント）が必要です。

---

## 5. 配布とオンボーディング

- 同じアプリを全組織に配布し、**組織コード**を伝える（管理コンソールの「設定」に表示）
- ユーザーには**ユーザーID + 初期パスワード**（管理コンソールで登録したもの）を伝える
- スマホ承認を使う場合は、承認する本人のスマホにアプリを入れてログインしておく

前 → [① サーバーの準備](01-backend-setup.md) / 次 → [③ 導入チェックリスト](03-checklist.md)
