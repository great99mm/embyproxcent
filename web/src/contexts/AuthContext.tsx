import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { api, setUnauthorizedHandler } from '../api/client';
import type { AuthMeResponse, LoginPayload } from '../types/api';

interface AuthContextValue {
  status: 'loading' | 'authenticated' | 'unauthenticated';
  authInfo: AuthMeResponse | null;
  error: string | null;
  refreshAuth: () => Promise<void>;
  login: (payload: LoginPayload) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * 全局认证上下文：启动时自动探测 /panel/api/v1/auth/me，并在接口返回 401 时平滑切换回登录态。
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<'loading' | 'authenticated' | 'unauthenticated'>('loading');
  const [authInfo, setAuthInfo] = useState<AuthMeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refreshAuth = useCallback(async () => {
    setError(null);
    try {
      const info = await api.auth.me();
      setAuthInfo(info);
      setStatus(info.authenticated ? 'authenticated' : 'unauthenticated');
    } catch (err) {
      setAuthInfo(null);
      setStatus('unauthenticated');
      setError(err instanceof Error ? err.message : '无法探测登录状态');
    }
  }, []);

  useEffect(() => {
    void refreshAuth();
  }, [refreshAuth]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setStatus('unauthenticated');
      setAuthInfo((prev) =>
        prev
          ? { ...prev, authenticated: false }
          : { authenticated: false, needs_setup: false, totp_enabled: false }
      );
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  const login = useCallback(async (payload: LoginPayload) => {
    await api.auth.login(payload);
    const info = await api.auth.me();
    setAuthInfo(info);
    setStatus(info.authenticated ? 'authenticated' : 'unauthenticated');
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.auth.logout();
    } finally {
      setStatus('unauthenticated');
      setAuthInfo((prev) =>
        prev
          ? { ...prev, authenticated: false }
          : { authenticated: false, needs_setup: false, totp_enabled: false }
      );
    }
  }, []);

  return (
    <AuthContext.Provider value={{ status, authInfo, error, refreshAuth, login, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth 必须在 AuthProvider 内使用');
  }
  return ctx;
}
