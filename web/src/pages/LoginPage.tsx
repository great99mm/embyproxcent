import {
  Activity,
  ChevronDown,
  ChevronUp,
  Info,
  KeyRound,
  Moon,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Navigate } from 'react-router-dom';
import { Button, Field, Input } from '../components/ui';
import { useAuth } from '../contexts/AuthContext';
import { useTheme } from '../contexts/ThemeContext';
import { useToast } from '../contexts/ToastContext';

/**
 * 登录与首次初始化引导页。
 * 根据 /panel/api/v1/auth/me 返回的 needs_setup 与 totp_enabled 状态动态调整表单提示。
 */
export function LoginPage() {
  const { status, authInfo, error: probeError, login, refreshAuth } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const toast = useToast();

  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [showTotp, setShowTotp] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  if (status === 'authenticated') {
    return <Navigate to="/" replace />;
  }

  const totpVisible = showTotp || Boolean(authInfo?.totp_enabled);
  const needsSetup = Boolean(authInfo?.needs_setup);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password.trim()) {
      setSubmitError('请输入管理员密码');
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    try {
      await login({
        password,
        totp_code: totpCode.trim() ? totpCode.trim() : undefined,
      });
      toast.success(needsSetup ? '初始化并登录成功' : '欢迎回到管理控制台');
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : '登录失败，请检查凭证');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="relative flex min-h-screen flex-col items-center justify-center px-4 py-12">
      <div className="absolute right-4 top-4 sm:right-6 sm:top-6">
        <button
          type="button"
          onClick={toggleTheme}
          className="glass-panel flex cursor-pointer items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
        >
          {theme === 'dark' ? (
            <>
              <Sun className="h-4 w-4" />
              切换浅色
            </>
          ) : (
            <>
              <Moon className="h-4 w-4" />
              切换深色
            </>
          )}
        </button>
      </div>

      <div className="w-full max-w-md">
        <div className="mb-8 flex flex-col items-center text-center">
          <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-accent/15 text-accent ring-1 ring-accent/25">
            <Activity className="h-7 w-7" />
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">
            Emby Proxy Center
          </h1>
          <p className="mt-1.5 text-sm text-ink-secondary">
            分布式反代推流与 Cloudflare 边缘智能调度面板
          </p>
        </div>

        <div className="glass-elevated rounded-3xl p-6 shadow-2xl shadow-black/25 sm:p-8">
          {needsSetup && (
            <div className="mb-5 flex items-start gap-3 rounded-2xl border border-accent/25 bg-accent/10 px-4 py-3 text-xs leading-relaxed text-ink">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
              <div>
                <p className="font-medium text-ink">检测到首次初始化状态</p>
                <p className="mt-1 text-ink-secondary">
                  管理员凭证尚未完成初始化。请输入您在 Worker Secret 中设置的初始密码，或直接输入新密码完成首次初始化登录，进入面板后可在系统设置中随时修改。
                </p>
              </div>
            </div>
          )}

          {probeError && (
            <div className="mb-5 flex items-center justify-between gap-2 rounded-2xl border border-warn/30 bg-warn/10 px-4 py-3 text-xs text-warn">
              <span>{probeError}</span>
              <button
                type="button"
                onClick={() => void refreshAuth()}
                className="shrink-0 font-medium underline underline-offset-2"
              >
                重试探测
              </button>
            </div>
          )}

          {submitError && (
            <div className="mb-5 rounded-2xl border border-danger/30 bg-danger/10 px-4 py-3 text-xs text-danger">
              {submitError}
            </div>
          )}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <Field label={needsSetup ? '初始管理员密码' : '管理员密码'} required>
              <div className="relative">
                <KeyRound className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-muted" />
                <Input
                  type="password"
                  autoComplete="current-password"
                  placeholder="请输入管理员密码"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="pl-10"
                  autoFocus
                />
              </div>
            </Field>

            {!authInfo?.totp_enabled && (
              <button
                type="button"
                onClick={() => setShowTotp((prev) => !prev)}
                className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-ink-secondary transition-colors hover:text-ink"
              >
                <ShieldCheck className="h-3.5 w-3.5 text-accent" />
                <span>使用 6 位动态验证码 (TOTP)</span>
                {showTotp ? (
                  <ChevronUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
              </button>
            )}

            {totpVisible && (
              <Field
                label="两步验证码 (TOTP)"
                hint="输入验证器应用中的 6 位数字动态口令"
              >
                <Input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={6}
                  placeholder="000000"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  className="font-mono tracking-[0.25em]"
                />
              </Field>
            )}

            <Button
              type="submit"
              variant="primary"
              loading={submitting}
              className="mt-2 h-11 w-full rounded-xl text-sm"
            >
              {needsSetup ? '初始化并进入控制台' : '登录控制台'}
            </Button>
          </form>
        </div>

        <p className="mt-6 text-center text-xs text-ink-muted">
          同源会话 Cookie 受 HttpOnly 与 SameSite=Strict 保护
        </p>
      </div>
    </div>
  );
}
