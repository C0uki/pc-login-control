// =====================================================
// 各画面で共通の部品
// =====================================================

import React, { type ReactNode } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextInputProps,
} from 'react-native';
import { colors } from './theme';

export function Card({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <View style={styles.root}>
      <View style={styles.card}>
        <Text style={styles.title}>{title}</Text>
        {subtitle && <Text style={styles.subtitle}>{subtitle}</Text>}
        {children}
      </View>
    </View>
  );
}

export function Field({ label, ...props }: TextInputProps & { label: string }) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        style={styles.input}
        placeholderTextColor={colors.placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        {...props}
      />
    </View>
  );
}

interface ButtonProps {
  label: string;
  onPress: () => void;
  kind?: 'primary' | 'secondary' | 'link';
  loading?: boolean;
  disabled?: boolean;
}
export function Button({ label, onPress, kind = 'primary', loading, disabled }: ButtonProps) {
  const off = disabled || loading;
  return (
    <Pressable
      accessibilityRole="button"
      style={({ pressed }) => [styles.btn, styles[kind], off && styles.off, pressed && !off && styles.pressed]}
      onPress={onPress}
      disabled={off}>
      {loading ? (
        <ActivityIndicator color={kind === 'primary' ? '#fff' : colors.primary} />
      ) : (
        <Text style={kind === 'primary' ? styles.primaryText : kind === 'link' ? styles.linkText : styles.secondaryText}>
          {label}
        </Text>
      )}
    </Pressable>
  );
}

export function Message({ text, kind }: { text: string; kind: 'error' | 'info' }) {
  const error = kind === 'error';
  return (
    <View
      accessibilityLiveRegion="polite"
      style={[styles.message, { backgroundColor: error ? colors.errorBg : colors.tint }]}>
      <Text style={[styles.messageText, { color: error ? colors.error : colors.text }]}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  card: {
    width: 460,
    maxWidth: '90%',
    backgroundColor: colors.card,
    borderColor: colors.cardBorder,
    borderWidth: 1,
    borderRadius: 22,
    paddingVertical: 40,
    paddingHorizontal: 44,
  },
  title: { color: colors.text, fontSize: 24, fontWeight: '600', textAlign: 'center' },
  subtitle: { color: colors.subtext, fontSize: 15, lineHeight: 22, marginTop: 8, textAlign: 'center' },
  field: { marginTop: 18 },
  label: { color: colors.text, fontSize: 14, fontWeight: '500', marginBottom: 6 },
  input: {
    backgroundColor: colors.inputBg,
    borderColor: colors.inputBorder,
    borderWidth: 1,
    borderRadius: 12,
    color: colors.text,
    fontSize: 17,
    paddingVertical: 13,
    paddingHorizontal: 16,
  },
  btn: { borderRadius: 100, paddingVertical: 15, alignItems: 'center', marginTop: 20 },
  primary: { backgroundColor: colors.primary },
  secondary: { borderColor: colors.primary, borderWidth: 1, marginTop: 12 },
  link: { paddingVertical: 8, marginTop: 14 },
  off: { opacity: 0.45 },
  pressed: { opacity: 0.8 },
  primaryText: { color: '#fff', fontSize: 17, fontWeight: '600' },
  secondaryText: { color: colors.primary, fontSize: 16, fontWeight: '600' },
  linkText: { color: colors.subtext, fontSize: 13 },
  message: { borderRadius: 12, paddingVertical: 12, paddingHorizontal: 14, marginTop: 18 },
  messageText: { fontSize: 14, lineHeight: 21 },
});
