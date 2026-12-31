// =====================================================
// 初回設定：組織コードの入力
// =====================================================

import React, { useState } from 'react';
import { getOrgInfo, type Org } from '@pclc/core';
import { Button, Card, Field, Message } from '../ui';

export default function SetupScreen({ onDone }: { onDone: (org: Org) => Promise<void> }) {
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (loading) return;
    if (!code.trim()) {
      setError('組織コードを入力してください。');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const r = await getOrgInfo(code);
      if (!r.success || !r.orgCode) throw new Error(r.message);
      await onDone({ code: r.orgCode, name: r.orgName ?? '' });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setLoading(false);
    }
  };

  return (
    <Card
      title="このPCの初期設定"
      subtitle="組織コードを入力してください。管理コンソールの「設定」に表示されています。入力は初回だけです。">
      {error && <Message kind="error" text={error} />}
      <Field
        label="組織コード"
        placeholder="例: K7QM-4XPD"
        value={code}
        onChangeText={setCode}
        autoCapitalize="characters"
        autoFocus
        editable={!loading}
        onSubmitEditing={submit}
      />
      <Button label="設定してロック画面へ" onPress={submit} loading={loading} />
    </Card>
  );
}
