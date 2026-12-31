// =====================================================
// 端末の状態（AsyncStorage に保存）
//   ・org:     組織コードと組織名。初回だけ入力する
//   ・session: ログイン中のユーザーとトークン（パスワードは保存しない）
// =====================================================

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getOrgInfo, login, logout, type Org } from '@pclc/core';

/** 2段階認証のコードが必要、または間違っている */
export class TotpRequired extends Error {}

export interface Session {
  userId: string;
  userName: string;
  isAdmin?: boolean;
  token: string;
}

interface AuthContextValue {
  org: Org | null;
  session: Session | null;
  loading: boolean;
  /** ログイン画面に出すお知らせ（有効期限切れなど） */
  notice: string | null;
  setOrgCode: (code: string) => Promise<void>;
  clearOrg: () => void;
  signIn: (userId: string, password: string, totp: string) => Promise<void>;
  signOut: () => void;
  /** サーバー側でログインが無効になったとき */
  expire: () => void;
}

const ORG_KEY = 'pclc.org';
const SESSION_KEY = 'pclc.session.v2';
const OLD_SESSION_KEY = 'pclc.session.v1'; // 旧版。パスワードのハッシュが入っているので消す

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [org, setOrg] = useState<Org | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try {
        AsyncStorage.removeItem(OLD_SESSION_KEY).catch(() => {});
        const [o, s] = await Promise.all([
          AsyncStorage.getItem(ORG_KEY),
          AsyncStorage.getItem(SESSION_KEY),
        ]);
        if (o) {
          setOrg(JSON.parse(o) as Org);
          if (s) setSession(JSON.parse(s) as Session);
        }
      } catch {
        // 破損データは無視（入力し直してもらう）
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const setOrgCode = useCallback(async (code: string) => {
    const r = await getOrgInfo(code);
    if (!r.success || !r.orgCode) throw new Error(r.message);
    const next: Org = { code: r.orgCode, name: r.orgName ?? '' };
    await AsyncStorage.setItem(ORG_KEY, JSON.stringify(next));
    setOrg(next);
  }, []);

  const clearOrg = useCallback(() => {
    AsyncStorage.removeItem(ORG_KEY).catch(() => {});
    setNotice(null);
    setOrg(null);
  }, []);

  const clearSession = useCallback(() => {
    AsyncStorage.removeItem(SESSION_KEY).catch(() => {});
    setSession(null);
  }, []);

  const signIn = useCallback(
    async (userId: string, password: string, totp: string) => {
      if (!org) throw new Error('組織コードを入力してください。');
      const r = await login('mobile', org.code, userId, password, totp);
      if (r.code === 'totp_required') throw new TotpRequired(r.message);
      if (!r.success || !r.token) throw new Error(r.message);
      const s: Session = {
        userId: r.userId ?? userId,
        userName: r.userName ?? '',
        isAdmin: r.isAdmin ?? r.isMaster ?? false,
        token: r.token,
      };
      await AsyncStorage.setItem(SESSION_KEY, JSON.stringify(s));
      setNotice(null);
      setSession(s);
    },
    [org],
  );

  const signOut = useCallback(() => {
    if (session) logout(session.token).catch(() => {});
    clearSession();
  }, [session, clearSession]);

  const expire = useCallback(() => {
    setNotice('ログインの有効期限が切れました。もう一度ログインしてください。');
    clearSession();
  }, [clearSession]);

  const value = useMemo(
    () => ({ org, session, loading, notice, setOrgCode, clearOrg, signIn, signOut, expire }),
    [org, session, loading, notice, setOrgCode, clearOrg, signIn, signOut, expire],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth は AuthProvider の内側で使用してください');
  return ctx;
}
