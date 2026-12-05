import React, { useCallback, useEffect, useState } from 'react';
import { AuthContext, type User } from './authContextBase';
import { clearSourceStorage } from '../utils/contentSession';

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      const storedToken = localStorage.getItem('token');
      const storedUser = localStorage.getItem('user');
      if (!storedToken || !storedUser) return null;
      return JSON.parse(storedUser) as User;
    } catch {
      return null;
    }
  });
  const [token, setToken] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      const storedToken = localStorage.getItem('token');
      const storedUser = localStorage.getItem('user');
      if (!storedToken || !storedUser) return null;
      // Validate the stored user JSON to avoid a partially-authenticated state.
      JSON.parse(storedUser);
      return storedToken;
    } catch {
      return null;
    }
  });

  const login = useCallback((newToken: string, newUser: User) => {
    if (localStorage.getItem('token') !== newToken) clearSourceStorage();
    setToken(newToken);
    setUser(newUser);
    localStorage.setItem('token', newToken);
    localStorage.setItem('user', JSON.stringify(newUser));
  }, []);

  const logout = useCallback(() => {
    void fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    setToken(null);
    setUser(null);
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    clearSourceStorage();
  }, []);

  useEffect(() => {
    const syncAccount = (event: StorageEvent) => {
      if (event.storageArea !== null && event.storageArea !== localStorage) return;
      if (event.key !== null && event.key !== 'token' && event.key !== 'user') return;
      let nextToken: string | null = null;
      let nextUser: User | null = null;
      try {
        const storedToken = localStorage.getItem('token');
        const storedUser = localStorage.getItem('user');
        const parsed = storedUser ? JSON.parse(storedUser) as User : null;
        if (storedToken && parsed && Number.isSafeInteger(parsed.id) && parsed.id > 0) {
          nextToken = storedToken; nextUser = parsed;
        }
      } catch { /* An incomplete session cannot retain the previous account. */ }
      if (nextToken === token && nextUser?.id === user?.id) {
        setUser(nextUser); return;
      }
      clearSourceStorage();
      setToken(nextToken); setUser(nextUser);
    };
    window.addEventListener('storage', syncAccount);
    return () => window.removeEventListener('storage', syncAccount);
  }, [token, user?.id]);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    const validate = async () => {
      try {
        const res = await fetch('/api/auth/me', {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });
        if (cancelled) return;
        if (res.status === 401) {
          logout();
          return;
        }
        if (!res.ok) return;
        const data: unknown = await res.json();
        if (cancelled || !data || typeof data !== 'object' || Array.isArray(data)) return;
        const payload = data as { user?: unknown };
        if (!payload.user || typeof payload.user !== 'object' || Array.isArray(payload.user)) return;
        const nextUser = payload.user as User;
        setUser(nextUser);
        localStorage.setItem('user', JSON.stringify(nextUser));
      } catch {
        // Ignore connectivity issues.
      }
    };
    void validate();
    return () => {
      cancelled = true;
    };
  }, [token, logout]);

  return (
    <AuthContext.Provider value={{ user, token, login, logout, isAuthenticated: !!user }}>
      <React.Fragment key={String(user?.id ?? 'anonymous') + ':' + (token ?? '')}>{children}</React.Fragment>
    </AuthContext.Provider>
  );
};
