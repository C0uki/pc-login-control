// =====================================================
// 利用中の画面：利用者・開始時刻・終了ボタン・自動ロックの予告
// =====================================================

import React, { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text } from 'react-native';
import type { PcUser } from '@pclc/core';
import KioskModule from '../native/KioskModule';
import { useAutoLock } from '../lib/useAutoLock';
import { colors } from '../theme';
import { Button, Card } from '../ui';

interface Props {
  user: PcUser;
  onEnd: (notice: string | null) => void;
}

export default function SessionScreen({ user, onEnd }: Props) {
  const [startedAt] = useState(() =>
    new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }),
  );
  const minutes = user.autoLockMinutes;
  const remaining = useAutoLock(minutes, () =>
    onEnd(`${minutes}分間操作がなかったため、自動でロックしました。`),
  );

  // 予告中だけ前面に出し、操作があれば元の作業に戻す
  const warning = remaining !== null;
  const warned = useRef(false);
  useEffect(() => {
    if (warning) KioskModule.bringToFront().catch(() => {});
    else if (warned.current) KioskModule.minimizeToBackground().catch(() => {});
    warned.current = warning;
  }, [warning]);

  if (warning) {
    return (
      <Card title="まもなく自動でロックします">
        <Text style={styles.count}>{remaining}秒</Text>
        <Text style={styles.text}>使い続ける場合は、マウスかキーボードを操作してください。</Text>
      </Card>
    );
  }
  return (
    <Card title={`${user.userName || user.userId} さんが利用中`} subtitle={`${startedAt} から利用しています`}>
      <Button label="利用を終了する" onPress={() => onEnd('利用を終了しました。')} />
      <Text style={styles.text}>
        席を離れるときは必ず押してください。開いているアプリやファイルは閉じません。
        {minutes > 0 ? `\n${minutes}分間操作がないと、自動でロックします。` : ''}
        {'\n'}このウィンドウは閉じずに、最小化してください。
      </Text>
    </Card>
  );
}

const styles = StyleSheet.create({
  count: { color: colors.text, fontSize: 64, fontWeight: '700', textAlign: 'center', marginTop: 16 },
  text: { color: colors.subtext, fontSize: 14, lineHeight: 22, marginTop: 18, textAlign: 'center' },
});
