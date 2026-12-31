// =====================================================
// ロック画面
//   ・ID + パスワード、または「スマホで承認する」でログイン
//   ・組織の変更には管理者パスワードが必要（別の組織に切り替えてロックを外せないように）
// =====================================================

import React, { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { checkOnline, login, verifyAdmin, type Org, type PcUser } from '@pclc/core';
import { requestMobileApproval, type Waiting } from '../lib/approval';
import { colors } from '../theme';
import { Button, Card, Field, Message } from '../ui';

const RETRY_WAIT_MS = 3000;

interface Props {
  org: Org;
  deviceName: string;
  notice: string | null;
  onLoginSuccess: (user: PcUser) => void;
  onResetOrg: () => Promise<void>;
}

export default function LoginScreen({ org, deviceName, notice, onLoginSuccess, onResetOrg }: Props) {
  const [userId, setUserId] = useState('');
  const [password, setPassword] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [mode, setMode] = useState<'login' | 'reset'>('login');
  const [busy, setBusy] = useState<'login' | 'approval' | null>(null);
  const [cooling, setCooling] = useState(false);
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [online, setOnline] = useState(true);
  const canceled = useRef(false);

  useEffect(() => {
    let mounted = true;
    const run = async () => {
      const ok = await checkOnline();
      if (mounted) setOnline(ok);
    };
    run();
    const id = setInterval(run, 30_000);
    return () => {
      mounted = false;
      canceled.current = true;
      clearInterval(id);
    };
  }, []);

  useEffect(() => {
    if (!cooling) return;
    const id = setTimeout(() => setCooling(false), RETRY_WAIT_MS);
    return () => clearTimeout(id);
  }, [cooling]);

  const locked = busy !== null || cooling;

  /** 入力漏れがなければ実行し、失敗したら理由を表示して数秒待たせる */
  const submit = async (kind: 'login' | 'approval', missing: string | null, action: () => Promise<void>) => {
    if (locked) return;
    if (missing) {
      setError(missing);
      return;
    }
    setBusy(kind);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPassword('');
      setAdminPassword('');
      setCooling(true);
    } finally {
      setWaiting(null);
      setBusy(null);
    }
  };

  const directLogin = () =>
    submit(
      'login',
      !userId.trim() ? 'ユーザーIDを入力してください。' : !password ? 'パスワードを入力してください。' : null,
      async () => {
        const r = await login('pc', org.code, userId.trim(), password);
        if (!r.success || !r.token) throw new Error(r.message);
        onLoginSuccess({
          userId: r.userId ?? userId.trim(),
          userName: r.userName ?? '',
          token: r.token,
          autoLockMinutes: r.autoLockMinutes ?? 0,
        });
      },
    );

  const mobileApproval = () =>
    submit('approval', userId.trim() ? null : '先にユーザーIDを入力してください。', async () => {
      canceled.current = false;
      const user = await requestMobileApproval(
        org.code,
        userId.trim(),
        deviceName,
        setWaiting,
        () => canceled.current,
      );
      if (user) onLoginSuccess(user);
    });

  const resetOrg = () =>
    submit('login', adminPassword ? null : '管理者パスワードを入力してください。', async () => {
      const r = await verifyAdmin(org.code, adminPassword);
      if (!r.success) throw new Error(r.message);
      await onResetOrg();
    });

  const switchMode = (next: 'login' | 'reset') => {
    setError(null);
    setPassword('');
    setAdminPassword('');
    setMode(next);
  };

  if (waiting) {
    return (
      <Card title="スマホで承認してください" subtitle={`${waiting.userName} さんのスマホに依頼を送りました`}>
        <View style={styles.match}>
          <Text style={styles.matchLabel}>確認番号</Text>
          <Text style={styles.matchCode}>{waiting.matchCode}</Text>
          <Text style={styles.matchLabel}>スマホに同じ番号が出ていれば「承認」を押します</Text>
        </View>
        <Button
          kind="secondary"
          label="やめる"
          onPress={() => {
            canceled.current = true;
          }}
        />
      </Card>
    );
  }

  if (mode === 'reset') {
    return (
      <Card title="組織コードを変更" subtitle={`今の組織: ${org.name}`}>
        {error && <Message kind="error" text={error} />}
        <Field
          label="今の組織の管理者パスワード"
          value={adminPassword}
          onChangeText={setAdminPassword}
          secureTextEntry
          autoFocus
          editable={!locked}
          onSubmitEditing={resetOrg}
        />
        <Button label="変更へ進む" onPress={resetOrg} loading={busy !== null} disabled={cooling} />
        <Button kind="secondary" label="戻る" onPress={() => switchMode('login')} disabled={busy !== null} />
      </Card>
    );
  }

  return (
    <Card title="ログインしてください" subtitle={org.name}>
      {!online && (
        <Message kind="error" text="インターネットに接続されていません。接続を確認してください。" />
      )}
      {error ? <Message kind="error" text={error} /> : notice && <Message kind="info" text={notice} />}
      <Field label="ユーザーID" value={userId} onChangeText={setUserId} autoFocus editable={busy === null} />
      <Field
        label="パスワード"
        value={password}
        onChangeText={setPassword}
        secureTextEntry
        editable={busy === null}
        onSubmitEditing={directLogin}
      />
      <Button label="ログイン" onPress={directLogin} loading={busy === 'login'} disabled={locked} />
      <Button
        kind="secondary"
        label="スマホで承認する（パスワード不要）"
        onPress={mobileApproval}
        loading={busy === 'approval'}
        disabled={locked}
      />
      <Button kind="link" label="管理者の方：組織コードを変更" onPress={() => switchMode('reset')} disabled={locked} />
    </Card>
  );
}

const styles = StyleSheet.create({
  match: { alignItems: 'center', backgroundColor: colors.bg, borderRadius: 16, padding: 20, marginTop: 22 },
  matchLabel: { color: colors.subtext, fontSize: 14 },
  matchCode: { color: colors.text, fontSize: 88, fontWeight: '700', letterSpacing: 6 },
});
