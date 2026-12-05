import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { useConfirm } from '../../contexts/useConfirm';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialMode?: AuthMode;
  initialEmail?: string;
  initialVerifyToken?: string;
  initialResetToken?: string;
}

type AuthMode = 'login' | 'register' | 'verify' | 'forgot' | 'reset';

const parseAuthErrorMessage = (data: unknown): string => {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const record = data as Record<string, unknown>;
    if (typeof record.message === 'string') return record.message;
  }
  return 'Authentication failed';
};

export default function AuthModal({
  isOpen,
  onClose,
  initialMode = 'login',
  initialEmail,
  initialVerifyToken,
  initialResetToken,
}: AuthModalProps) {
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [email, setEmail] = useState(initialEmail || '');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [verifyToken, setVerifyToken] = useState(initialVerifyToken || '');
  const [resetToken, setResetToken] = useState(initialResetToken || '');
  const [error, setError] = useState('');
  const [info, setInfo] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const { login } = useAuth();
  const { confirm } = useConfirm();
  const [hasUserInput, setHasUserInput] = useState(false);

  const isEmailRequired = mode === 'login' || mode === 'register' || mode === 'forgot';
  const emailLabel = mode === 'verify' || mode === 'reset' ? 'Email (optional)' : 'Email';

  const switchMode = useCallback((nextMode: AuthMode) => {
    setMode(nextMode);
    setError('');
    setInfo('');
  }, []);

  const title = useMemo(() => {
    if (mode === 'register') return 'Create Account';
    if (mode === 'verify') return 'Verify Email';
    if (mode === 'forgot') return 'Reset Password';
    if (mode === 'reset') return 'Set New Password';
    return 'Welcome Back';
  }, [mode]);

  useEffect(() => {
    if (!isOpen) return;
    setMode(initialMode);
    if (initialEmail) setEmail(initialEmail);
    if (initialVerifyToken) setVerifyToken(initialVerifyToken);
    if (initialResetToken) setResetToken(initialResetToken);
    setError('');
    setInfo('');
    setPassword('');
    setNewPassword('');
    setHasUserInput(false);
  }, [isOpen, initialMode, initialEmail, initialVerifyToken, initialResetToken]);

  const closeAndCleanupUrl = useCallback(() => {
    try {
      if (typeof window !== 'undefined') {
        const url = new URL(window.location.href);
        url.searchParams.delete('verifyToken');
        url.searchParams.delete('resetToken');
        url.searchParams.delete('token');
        url.searchParams.delete('email');
        window.history.replaceState({}, '', url.toString());
      }
    } catch {
      /* ignore */
    }
    onClose();
  }, [onClose]);

  const hasUnsavedInput = useMemo(() => {
    if (!hasUserInput) return false;
    const initialEmailValue = initialEmail || '';
    const initialVerifyValue = initialVerifyToken || '';
    const initialResetValue = initialResetToken || '';
    return (
      email !== initialEmailValue ||
      Boolean(password) ||
      Boolean(newPassword) ||
      verifyToken !== initialVerifyValue ||
      resetToken !== initialResetValue
    );
  }, [email, hasUserInput, initialEmail, initialResetToken, initialVerifyToken, newPassword, password, resetToken, verifyToken]);

  const requestClose = useCallback(async () => {
    if (!hasUnsavedInput) {
      closeAndCleanupUrl();
      return;
    }
    const ok = await confirm({
      title: 'Discard changes?',
      description: 'You have unsaved input. Close this dialog anyway?',
      confirmText: 'Discard',
      cancelText: 'Keep editing',
      tone: 'danger',
    });
    if (ok) closeAndCleanupUrl();
  }, [closeAndCleanupUrl, confirm, hasUnsavedInput]);

  const dialogRef = useFocusTrap<HTMLDivElement>(isOpen, () => {
    void requestClose();
  });
  useBodyScrollLock(isOpen);

  const handleResendVerification = async () => {
    const emailValue = email.trim();
    if (!emailValue) {
      setError('Email is required.');
      return;
    }
    setLoading(true);
    setError('');
    setInfo('');
    try {
      const resp = await fetch('/api/auth/resend-verification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: emailValue }),
      });
      const data: unknown = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(parseAuthErrorMessage(data));
      }
      setInfo(typeof (data as { message?: unknown }).message === 'string' ? (data as { message: string }).message : 'Verification email sent.');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleVerify = async () => {
    if (!verifyToken.trim()) {
      setError('Verification token is required.');
      return;
    }
    setLoading(true);
    setError('');
    setInfo('');
    try {
      const resp = await fetch('/api/auth/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: verifyToken.trim(), email: email.trim() || undefined }),
      });
      const data: unknown = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(parseAuthErrorMessage(data));
      }
      setInfo(typeof (data as { message?: unknown }).message === 'string' ? (data as { message: string }).message : 'Email verified.');
      setMode('login');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleForgot = async () => {
    const emailValue = email.trim();
    if (!emailValue) {
      setError('Email is required.');
      return;
    }
    setLoading(true);
    setError('');
    setInfo('');
    try {
      const resp = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: emailValue }),
      });
      const data: unknown = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(parseAuthErrorMessage(data));
      }
      setInfo(typeof (data as { message?: unknown }).message === 'string' ? (data as { message: string }).message : 'If the account exists, instructions were sent.');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleReset = async () => {
    if (!resetToken.trim()) {
      setError('Reset token is required.');
      return;
    }
    if (!newPassword) {
      setError('New password is required.');
      return;
    }
    setLoading(true);
    setError('');
    setInfo('');
    try {
      const resp = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: resetToken.trim(), new_password: newPassword }),
      });
      const data: unknown = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(parseAuthErrorMessage(data));
      }
      setInfo(typeof (data as { message?: unknown }).message === 'string' ? (data as { message: string }).message : 'Password reset successful.');
      setMode('login');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setInfo('');
    setLoading(true);

    try {
      if (mode === 'verify') {
        await handleVerify();
        return;
      }
      if (mode === 'forgot') {
        await handleForgot();
        return;
      }
      if (mode === 'reset') {
        await handleReset();
        return;
      }

      const endpoint = mode === 'login' ? '/api/auth/login' : '/api/auth/register';
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password }),
      });

      const data: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new Error(parseAuthErrorMessage(data));
      }

      if (mode === 'login') {
        const record = data as { token?: string; user?: unknown };
        if (!record.token || !record.user) {
          throw new Error('Login response missing token/user.');
        }
        login(record.token, record.user as never);
        closeAndCleanupUrl();
      } else {
        // After register, try auto login. If the backend requires email verification, login will return 403.
        const loginResp = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: email.trim(), password }),
        });
        const loginData: unknown = await loginResp.json().catch(() => ({}));
        if (loginResp.ok) {
          const record = loginData as { token?: string; user?: unknown };
          if (!record.token || !record.user) {
            throw new Error('Login response missing token/user.');
          }
          login(record.token, record.user as never);
          closeAndCleanupUrl();
        } else {
          const message = parseAuthErrorMessage(loginData);
          if (loginResp.status === 403) {
            setMode('verify');
            setInfo(message || 'Registration successful. Please verify your email before logging in.');
          } else {
            setMode('login');
            setInfo('Registration successful. Please log in.');
          }
        }
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 animate-modal-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) void requestClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="auth-modal-title"
        tabIndex={-1}
        className="bg-white rounded-lg shadow-xl p-6 w-96 animate-modal-content"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <h2 id="auth-modal-title" className="text-2xl font-bold mb-6 text-gray-800">
          {title}
        </h2>

        {info && (
          <div className="bg-blue-50 border border-blue-200 text-blue-800 px-4 py-3 rounded mb-4 text-sm">
            {info}
          </div>
        )}
        {error && (
          <div className="bg-red-100 border border-red-400 text-red-700 px-4 py-3 rounded mb-4 text-sm">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="auth-email" className="block text-sm font-medium text-gray-700 mb-1">
              {emailLabel}
            </label>
            <input
              id="auth-email"
              name="email"
              type="email"
              value={email}
              onChange={(e) => {
                setHasUserInput(true);
                setEmail(e.target.value);
              }}
              autoComplete="email"
              className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              required={isEmailRequired}
              disabled={loading}
            />
          </div>

          {(mode === 'login' || mode === 'register') && (
            <div>
              <label htmlFor="auth-password" className="block text-sm font-medium text-gray-700 mb-1">
                Password
              </label>
                <input
                  id="auth-password"
                  name="password"
                  type="password"
                  value={password}
                  onChange={(e) => {
                    setHasUserInput(true);
                    setPassword(e.target.value);
                  }}
                  autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                  className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                  required
                  disabled={loading}
                />
              </div>
            )}

          {mode === 'verify' && (
            <div>
              <label htmlFor="auth-verify-token" className="block text-sm font-medium text-gray-700 mb-1">
                Verification Token
              </label>
                <input
                  id="auth-verify-token"
                  name="verifyToken"
                  type="text"
                  value={verifyToken}
                  onChange={(e) => {
                    setHasUserInput(true);
                    setVerifyToken(e.target.value);
                  }}
                  autoFocus
                  autoComplete="one-time-code"
                  className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                  required
                  disabled={loading}
                />
              <div className="mt-2 flex items-center justify-between text-xs">
                <button
                  type="button"
                  onClick={handleResendVerification}
                  disabled={loading}
                  className="text-blue-600 hover:underline disabled:opacity-60"
                >
                  Resend verification email
                </button>
                <button
                  type="button"
                  onClick={() => switchMode('login')}
                  className="text-gray-500 hover:underline"
                >
                  Back to login
                </button>
              </div>
            </div>
          )}

          {mode === 'reset' && (
            <>
              <div>
                <label htmlFor="auth-reset-token" className="block text-sm font-medium text-gray-700 mb-1">
                  Reset Token
                </label>
                  <input
                    id="auth-reset-token"
                    name="resetToken"
                    type="text"
                    value={resetToken}
                    onChange={(e) => {
                      setHasUserInput(true);
                      setResetToken(e.target.value);
                    }}
                    autoComplete="one-time-code"
                    className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                    required
                    disabled={loading}
                  />
              </div>
              <div>
                <label htmlFor="auth-new-password" className="block text-sm font-medium text-gray-700 mb-1">
                  New Password
                </label>
                  <input
                    id="auth-new-password"
                    name="newPassword"
                    type="password"
                    value={newPassword}
                    onChange={(e) => {
                      setHasUserInput(true);
                      setNewPassword(e.target.value);
                    }}
                    autoFocus
                    autoComplete="new-password"
                    className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                    required
                    disabled={loading}
                  />
                </div>
            </>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full bg-blue-600 text-white py-2 px-4 rounded-md hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50"
          >
            {loading
              ? 'Processing...'
              : mode === 'login'
                ? 'Log In'
                : mode === 'register'
                  ? 'Sign Up'
                  : mode === 'verify'
                    ? 'Verify'
                    : mode === 'forgot'
                      ? 'Send reset email'
                      : 'Reset password'}
          </button>
        </form>

        <div className="mt-4 text-center text-sm text-gray-600">
          {mode === 'login' ? (
            <>
              Don't have an account?{' '}
              <button
                onClick={() => switchMode('register')}
                className="text-blue-600 hover:underline font-medium"
              >
                Sign up
              </button>
            </>
          ) : mode === 'register' ? (
            <>
              Already have an account?{' '}
              <button
                onClick={() => switchMode('login')}
                className="text-blue-600 hover:underline font-medium"
              >
                Log in
              </button>
            </>
          ) : null}
        </div>

        {mode === 'login' && (
          <div className="mt-3 text-center text-sm">
            <button
              type="button"
              onClick={() => switchMode('forgot')}
              className="text-blue-600 hover:underline font-medium"
            >
              Forgot password?
            </button>
          </div>
        )}
        
        {mode === 'forgot' && (
          <div className="mt-3 flex items-center justify-between text-xs text-gray-600">
            <span>We will email you a reset link if the account exists.</span>
            <button type="button" onClick={() => switchMode('login')} className="text-blue-600 hover:underline font-medium">
              Back to login
            </button>
          </div>
        )}

        <button type="button" onClick={() => void requestClose()} className="mt-4 w-full text-gray-500 text-sm hover:text-gray-700">
            Cancel
        </button>
      </div>
    </div>
  );
}
