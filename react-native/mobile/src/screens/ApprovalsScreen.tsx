// =====================================================
// モバイル: PC ログイン承認一覧
//   ・承認待ちの依頼と確認番号をポーリング表示
//   ・承認 / 拒否
// =====================================================

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  listRequests,
  respondRequest,
  APPROVAL_POLL_INTERVAL_MS,
  type ApprovalRequest,
} from '@pclc/core';
import { useAuth } from '../context/AuthContext';
import { colors } from '../theme';

export default function ApprovalsScreen() {
  const { session, expire } = useAuth();
  const [requests, setRequests] = useState<ApprovalRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [actingId, setActingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useRef(true);

  const load = useCallback(
    async (isRefresh = false) => {
      if (!session) return;
      if (isRefresh) setRefreshing(true);
      try {
        const res = await listRequests(session.token);
        if (!mounted.current) return;
        if (res.success) {
          setRequests(res.requests ?? []);
          setError(null);
        } else if (res.code === 'unauthorized') {
          expire();
        } else {
          setError(res.message);
        }
      } catch (e) {
        if (mounted.current) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (mounted.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [session, expire],
  );

  // 初回 + ポーリング
  useEffect(() => {
    mounted.current = true;
    load();
    const id = setInterval(() => load(), APPROVAL_POLL_INTERVAL_MS);
    return () => {
      mounted.current = false;
      clearInterval(id);
    };
  }, [load]);

  const respond = useCallback(
    async (req: ApprovalRequest, decision: 'approve' | 'deny') => {
      if (!session || actingId) return;
      setActingId(req.requestId);
      try {
        const res = await respondRequest(session.token, req.requestId, decision);
        setNotice(res.success ? `${req.userName || req.userId} さんのログインを${res.message}` : null);
        setError(res.success ? null : res.message);
        // 応答後は一覧から除去
        setRequests((prev) => prev.filter((r) => r.requestId !== req.requestId));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setActingId(null);
      }
    },
    [session, actingId],
  );

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={colors.primary} size="large" />
      </View>
    );
  }

  return (
    <View style={styles.root}>
      {error && (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{error}</Text>
        </View>
      )}
      {notice && requests.length === 0 && (
        <View style={styles.noticeBox} accessibilityLiveRegion="polite">
          <Text style={styles.noticeText}>{notice}</Text>
        </View>
      )}
      <FlatList
        data={requests}
        keyExtractor={(item) => item.requestId}
        contentContainerStyle={requests.length === 0 && styles.emptyContainer}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => load(true)}
            tintColor={colors.primary}
          />
        }
        ListEmptyComponent={
          <View style={styles.empty}>
            <Text style={styles.emptyText}>承認待ちはありません</Text>
            <Text style={styles.emptySub}>
              PCで「スマホで承認する」を押すと、ここに自動で表示されます。
            </Text>
          </View>
        }
        renderItem={({ item }) => {
          const acting = actingId === item.requestId;
          return (
            <View style={styles.item}>
              <Text style={styles.itemUser}>{item.userName || item.userId} さんのログイン</Text>
              <Text style={styles.itemMeta}>
                PC: {item.deviceName} ／ {formatTime(item.createdAt)}
              </Text>
              <View style={styles.match}>
                <Text style={styles.matchLabel}>確認番号</Text>
                <Text style={styles.matchCode}>{item.matchCode ?? '--'}</Text>
                <Text style={styles.matchHelp}>
                  PCの画面と同じ番号なら承認してください。{'\n'}違う番号や、心当たりがない場合は拒否してください。
                </Text>
              </View>
              <View style={styles.actions}>
                <Pressable
                  style={({ pressed }) => [
                    styles.btn,
                    styles.deny,
                    (acting || !!actingId) && styles.btnDisabled,
                    pressed && styles.btnPressed,
                  ]}
                  disabled={!!actingId}
                  onPress={() => respond(item, 'deny')}>
                  <Text style={styles.denyText}>拒否</Text>
                </Pressable>
                <Pressable
                  style={({ pressed }) => [
                    styles.btn,
                    styles.approve,
                    (acting || !!actingId) && styles.btnDisabled,
                    pressed && styles.btnPressed,
                  ]}
                  disabled={!!actingId}
                  onPress={() => respond(item, 'approve')}>
                  {acting ? (
                    <ActivityIndicator color="#fff" />
                  ) : (
                    <Text style={styles.approveText}>承認</Text>
                  )}
                </Pressable>
              </View>
            </View>
          );
        }}
      />
    </View>
  );
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg },
  emptyContainer: { flexGrow: 1, justifyContent: 'center' },
  empty: { alignItems: 'center', padding: 40 },
  emptyText: { color: colors.text, fontSize: 15, fontWeight: '600' },
  emptySub: { color: colors.subtext, fontSize: 13, marginTop: 6, textAlign: 'center' },
  item: {
    backgroundColor: colors.card,
    borderColor: colors.cardBorder,
    borderWidth: 1,
    borderRadius: 16,
    padding: 18,
    marginHorizontal: 16,
    marginTop: 12,
    shadowColor: '#000',
    shadowOpacity: 0.05,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 4 },
    elevation: 2,
  },
  itemUser: { color: colors.text, fontSize: 17, fontWeight: '600' },
  itemMeta: { color: colors.subtext, fontSize: 13, marginTop: 4 },
  match: {
    backgroundColor: colors.bg,
    borderRadius: 12,
    padding: 14,
    marginTop: 14,
    alignItems: 'center',
  },
  matchLabel: { color: colors.subtext, fontSize: 13 },
  matchCode: { color: colors.text, fontSize: 48, fontWeight: '700', letterSpacing: 4 },
  matchHelp: { color: colors.subtext, fontSize: 13, lineHeight: 19, textAlign: 'center' },
  actions: { flexDirection: 'row', marginTop: 16, gap: 10 },
  btn: { flex: 1, borderRadius: 100, paddingVertical: 13, alignItems: 'center' },
  approve: { backgroundColor: colors.primary },
  approveText: { color: '#fff', fontSize: 15, fontWeight: '600' },
  deny: { backgroundColor: colors.dangerBg },
  denyText: { color: colors.danger, fontSize: 15, fontWeight: '600' },
  btnDisabled: { opacity: 0.45 },
  btnPressed: { opacity: 0.85 },
  errorBox: {
    backgroundColor: colors.dangerBg,
    borderRadius: 12,
    padding: 12,
    margin: 16,
  },
  noticeBox: { backgroundColor: colors.successBg, borderRadius: 12, padding: 12, margin: 16 },
  noticeText: { color: colors.success, fontSize: 14 },
  errorText: { color: colors.danger, fontSize: 13 },
});
