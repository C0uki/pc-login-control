// =====================================================
// PC Login Control (Windows) — ルートコンポーネント
//   組織コードの設定（初回だけ）→ ロック画面 → 利用中 → ロック画面 …
//   ロック中だけキオスクモードを有効にする。
// =====================================================

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StatusBar, StyleSheet, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { logout, type Org, type PcUser } from '@pclc/core';
import KioskModule from './native/KioskModule';
import LoginScreen from './screens/LoginScreen';
import SessionScreen from './screens/SessionScreen';
import SetupScreen from './screens/SetupScreen';
import { colors } from './theme';

const ORG_KEY = 'pclc.org';

export default function App() {
  const [org, setOrg] = useState<Org | null>(null);
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState<PcUser | null>(null);
  const [lockNotice, setLockNotice] = useState<string | null>(null);
  const [deviceName, setDeviceName] = useState('PC');
  const userRef = useRef<PcUser | null>(null);

  useEffect(() => {
    AsyncStorage.getItem(ORG_KEY)
      .then((raw) => raw && setOrg(JSON.parse(raw) as Org))
      .catch(() => {})
      .finally(() => setLoading(false));
    KioskModule.getDeviceName()
      .then((name) => name && setDeviceName(name))
      .catch(() => {});

    // 終了時：利用終了を記録し、制限を解除する（強制終了では実行されない）
    return () => {
      if (userRef.current) logout(userRef.current.token).catch(() => {});
      KioskModule.disableKioskMode().catch(() => {});
    };
  }, []);

  // 組織が未設定の間は、設定できなくならないようにロックしない。
  // 前回異常終了してタスクマネージャーが無効のまま残っていても、ここで元に戻る。
  const locked = !loading && !!org && !user;
  useEffect(() => {
    if (loading) return;
    (async () => {
      if (locked) {
        await KioskModule.enableKioskMode().catch(() => {});
        await KioskModule.bringToFront().catch(() => {});
      } else {
        await KioskModule.disableKioskMode().catch(() => {});
        if (userRef.current) await KioskModule.minimizeToBackground().catch(() => {});
      }
    })();
  }, [loading, locked]);

  const saveOrg = useCallback(async (next: Org) => {
    await AsyncStorage.setItem(ORG_KEY, JSON.stringify(next));
    setOrg(next);
  }, []);
  const clearOrg = useCallback(async () => {
    await AsyncStorage.removeItem(ORG_KEY);
    setOrg(null);
  }, []);

  const start = useCallback((u: PcUser) => {
    userRef.current = u;
    setLockNotice(null);
    setUser(u);
  }, []);

  const lock = useCallback((notice: string | null) => {
    const u = userRef.current;
    if (!u) return;
    userRef.current = null;
    setUser(null); // 記録の成否にかかわらず、先にロックする
    setLockNotice(notice);
    recordEnd(u.token);
  }, []);

  let screen = <ActivityIndicator style={styles.loading} color={colors.primary} size="large" />;
  if (!loading) {
    screen = !org ? (
      <SetupScreen onDone={saveOrg} />
    ) : user ? (
      <SessionScreen user={user} onEnd={lock} />
    ) : (
      <LoginScreen
        org={org}
        deviceName={deviceName}
        notice={lockNotice}
        onLoginSuccess={start}
        onResetOrg={clearOrg}
      />
    );
  }

  return (
    <View style={styles.container}>
      <StatusBar hidden />
      {screen}
    </View>
  );
}

/** 利用終了を記録する。通信できない場合は、間隔をあけて数回だけやり直す */
async function recordEnd(token: string): Promise<void> {
  for (const waitMs of [0, 5_000, 30_000, 120_000]) {
    await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
    try {
      await logout(token);
      return;
    } catch {
      // 次の回へ
    }
  }
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  loading: { flex: 1 },
});
