// =====================================================
// モバイル: 初回の組織コード入力 → ログイン
// =====================================================

import React, { useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { TotpRequired, useAuth } from '../context/AuthContext';
import { colors } from '../theme';

export default function LoginScreen() {
  const { org, notice, setOrgCode, clearOrg, signIn } = useAuth();
  const [code, setCode] = useState('');
  const [userId, setUserId] = useState('');
  const [password, setPassword] = useState('');
  /** null = 2段階認証のコードは不要（サーバーから求められたら入力欄を出す） */
  const [totp, setTotp] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (missing: string | null, action: () => Promise<void>) => {
    if (loading) return;
    if (missing) {
      setError(missing);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      await action(); // 成功すると、次の画面に自動で切り替わる
    } catch (e) {
      if (e instanceof TotpRequired) setTotp('');
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };
  const submitCode = () =>
    submit(code.trim() ? null : '組織コードを入力してください。', () => setOrgCode(code));
  const submitLogin = () =>
    submit(
      !userId.trim() ? 'ユーザーIDを入力してください。' : !password ? 'パスワードを入力してください。' : null,
      () => signIn(userId.trim(), password, totp ?? ''),
    );

  const message = error ?? notice;
  const inputProps = {
    style: styles.input,
    placeholderTextColor: colors.placeholder,
    autoCorrect: false,
    editable: !loading,
  };

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={styles.card}>
        <Text style={styles.title}>{org ? 'ログイン' : '組織コードを入力'}</Text>
        <Text style={styles.subtitle}>
          {org
            ? 'PCのログインをスマホから承認できます。'
            : '管理者から受け取った8文字のコードです。入力は初回だけです。'}
        </Text>

        {message && (
          <View style={styles.errorBox} accessibilityLiveRegion="polite">
            <Text style={styles.errorText}>{message}</Text>
          </View>
        )}

        {org ? (
          <>
            <View style={styles.org}>
              <Text style={styles.orgName}>{org.name}</Text>
              <Pressable
                hitSlop={10}
                disabled={loading}
                onPress={() => {
                  setError(null);
                  clearOrg();
                }}>
                <Text style={styles.link}>変更</Text>
              </Pressable>
            </View>
            <Text style={styles.label}>ユーザーID</Text>
            <TextInput
              {...inputProps}
              accessibilityLabel="ユーザーID"
              value={userId}
              onChangeText={setUserId}
              autoCapitalize="none"
            />
            <Text style={styles.help}>管理者の場合は「MASTER」と入力します。</Text>
            <Text style={styles.label}>パスワード</Text>
            <TextInput
              {...inputProps}
              accessibilityLabel="パスワード"
              value={password}
              onChangeText={setPassword}
              secureTextEntry
              autoCapitalize="none"
              onSubmitEditing={submitLogin}
            />
            {totp !== null && (
              <>
                <Text style={styles.label}>認証アプリの6桁のコード</Text>
                <TextInput
                  {...inputProps}
                  accessibilityLabel="認証アプリの6桁のコード"
                  value={totp}
                  onChangeText={setTotp}
                  keyboardType="number-pad"
                  textContentType="oneTimeCode"
                  maxLength={6}
                  onSubmitEditing={submitLogin}
                />
              </>
            )}
          </>
        ) : (
          <>
            <Text style={styles.label}>組織コード</Text>
            <TextInput
              {...inputProps}
              accessibilityLabel="組織コード"
              value={code}
              onChangeText={setCode}
              placeholder="例: K7QM-4XPD"
              autoCapitalize="characters"
              onSubmitEditing={submitCode}
            />
          </>
        )}

        <Pressable
          style={({ pressed }) => [
            styles.btn,
            loading && styles.btnDisabled,
            pressed && !loading && styles.btnPressed,
          ]}
          onPress={org ? submitLogin : submitCode}
          disabled={loading}>
          {loading ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <Text style={styles.btnText}>{org ? 'ログイン' : '次へ'}</Text>
          )}
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg, justifyContent: 'center', padding: 24 },
  card: {
    backgroundColor: colors.card,
    borderColor: colors.cardBorder,
    borderWidth: 1,
    borderRadius: 20,
    padding: 28,
    shadowColor: '#000',
    shadowOpacity: 0.06,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 8 },
    elevation: 3,
  },
  title: { color: colors.text, fontSize: 22, fontWeight: '600' },
  subtitle: { color: colors.subtext, fontSize: 14, lineHeight: 20, marginTop: 6 },
  org: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.bg,
    borderRadius: 12,
    padding: 14,
    marginTop: 18,
  },
  orgName: { flex: 1, color: colors.text, fontSize: 15, fontWeight: '600' },
  link: { color: colors.primary, fontSize: 15, fontWeight: '500' },
  help: { color: colors.subtext, fontSize: 12, marginTop: 6 },
  label: { color: colors.text, fontSize: 14, fontWeight: '500', marginBottom: 6, marginTop: 18 },
  input: {
    backgroundColor: colors.inputBg,
    borderColor: colors.inputBorder,
    borderWidth: 1,
    borderRadius: 12,
    color: colors.text,
    fontSize: 16,
    paddingVertical: 13,
    paddingHorizontal: 16,
  },
  btn: {
    backgroundColor: colors.primary,
    borderRadius: 100,
    paddingVertical: 15,
    alignItems: 'center',
    marginTop: 24,
  },
  btnText: { color: '#fff', fontSize: 17, fontWeight: '600' },
  btnDisabled: { opacity: 0.45 },
  btnPressed: { opacity: 0.85 },
  errorBox: {
    backgroundColor: colors.dangerBg,
    borderRadius: 12,
    padding: 12,
    marginTop: 16,
  },
  errorText: { color: colors.danger, fontSize: 13 },
});
