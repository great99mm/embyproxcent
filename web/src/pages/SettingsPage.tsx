import {
  Cloud,
  DatabaseBackup,
  Download,
  Key,
  Lock,
  Plus,
  RefreshCw,
  Save,
  Shield,
  Trash2,
  Upload,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { api } from '../api/client';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  CopyButton,
  EmptyState,
  ErrorBanner,
  Field,
  Input,
  LoadingState,
  Modal,
  PageHeader,
  Select,
  Switch,
  Textarea,
} from '../components/ui';
import { useToast } from '../contexts/ToastContext';
import type { ApiKeyItem, GlobalSettings, IpBindingMode, UserRole } from '../types/api';
import {
  BYTES_PER_GB,
  bytesToGb,
  formatDateTime,
  formatRelativeTime,
  parseTextList,
} from '../utils/format';

type SettingsTab = 'security_policy' | 'worker_quota' | 'panel_auth' | 'backup';

interface SettingsDraft {
  default_ip_binding: IpBindingMode;
  referer_whitelist: string;
  ip_whitelist: string;
  ip_blacklist: string;
  blocked_countries: string;
  blocked_user_agents: string;
  worker_daily_req_limit: number;
  worker_monthly_gb_limit: number;
  default_cache_ttl_sec: number;
  log_retention_days: number;
  cf_graphql_enabled: boolean;
  cf_account_id: string;
  cf_zone_id: string;
  cf_api_token: string;
  cf_api_token_configured: boolean;
}

const DEFAULT_SETTINGS_DRAFT: SettingsDraft = {
  default_ip_binding: 'subnet',
  referer_whitelist: '',
  ip_whitelist: '',
  ip_blacklist: '',
  blocked_countries: '',
  blocked_user_agents: 'aria2\nwget\ncurl\nIDM',
  worker_daily_req_limit: 80000,
  worker_monthly_gb_limit: 500,
  default_cache_ttl_sec: 86400,
  log_retention_days: 14,
  cf_graphql_enabled: false,
  cf_account_id: '',
  cf_zone_id: '',
  cf_api_token: '',
  cf_api_token_configured: false,
};

function settingsToDraft(settings: GlobalSettings): SettingsDraft {
  return {
    default_ip_binding: settings.default_ip_binding ?? 'subnet',
    referer_whitelist: (settings.referer_whitelist ?? []).join('\n'),
    ip_whitelist: (settings.ip_whitelist ?? []).join('\n'),
    ip_blacklist: (settings.ip_blacklist ?? []).join('\n'),
    blocked_countries: (settings.blocked_countries ?? []).join(', '),
    blocked_user_agents: (settings.blocked_user_agents ?? []).join('\n'),
    worker_daily_req_limit: Number(settings.worker_daily_req_limit ?? 80000),
    worker_monthly_gb_limit: bytesToGb(settings.worker_monthly_bytes_limit) || 500,
    default_cache_ttl_sec: Number(settings.default_cache_ttl_sec ?? 86400),
    log_retention_days: Number(settings.log_retention_days ?? 14),
    cf_graphql_enabled: Boolean(settings.cf_graphql_enabled),
    cf_account_id: settings.cf_account_id ?? '',
    cf_zone_id: settings.cf_zone_id ?? '',
    cf_api_token: '',
    cf_api_token_configured: Boolean(settings.cf_api_token_configured || settings.cf_api_token),
  };
}

/**
 * 系统设置页：包含全局防盗链策略、Worker 免费版配额与 GraphQL 校准、管理员密码与 API Key、JSON 备份恢复。
 */
export function SettingsPage() {
  const toast = useToast();
  const [tab, setTab] = useState<SettingsTab>('security_policy');
  const [draft, setDraft] = useState<SettingsDraft>(DEFAULT_SETTINGS_DRAFT);
  const [apiKeys, setApiKeys] = useState<ApiKeyItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingSettings, setSavingSettings] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 修改管理员密码
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);

  // API Key 管理
  const [keyName, setKeyName] = useState('');
  const [keyRole, setKeyRole] = useState<UserRole>('readonly');
  const [creatingKey, setCreatingKey] = useState(false);
  const [createdRawKey, setCreatedRawKey] = useState<{ name: string; rawKey: string } | null>(null);
  const [deleteKeyTarget, setDeleteKeyTarget] = useState<ApiKeyItem | null>(null);
  const [deletingKey, setDeletingKey] = useState(false);

  // 备份与恢复
  const [exporting, setExporting] = useState(false);
  const [importText, setImportText] = useState('');
  const [importConfirmOpen, setImportConfirmOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadAll = useCallback(async () => {
    setError(null);
    try {
      const [settingsRes, keysRes] = await Promise.all([
        api.settings.get(),
        api.auth.listApiKeys(),
      ]);
      if (settingsRes.settings) {
        setDraft(settingsToDraft(settingsRes.settings));
      }
      setApiKeys(keysRes.items ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载系统设置失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSaveSettings = async (e: FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    try {
      const payload: Partial<GlobalSettings> = {
        default_ip_binding: draft.default_ip_binding,
        referer_whitelist: parseTextList(draft.referer_whitelist),
        ip_whitelist: parseTextList(draft.ip_whitelist),
        ip_blacklist: parseTextList(draft.ip_blacklist),
        blocked_countries: parseTextList(draft.blocked_countries).map((c) => c.toUpperCase()),
        blocked_user_agents: parseTextList(draft.blocked_user_agents),
        worker_daily_req_limit: Math.max(1000, Math.round(Number(draft.worker_daily_req_limit) || 80000)),
        worker_monthly_bytes_limit: Math.max(
          0,
          Math.round((Number(draft.worker_monthly_gb_limit) || 0) * BYTES_PER_GB)
        ),
        default_cache_ttl_sec: Math.max(60, Math.round(Number(draft.default_cache_ttl_sec) || 86400)),
        log_retention_days: Math.max(1, Math.min(90, Math.round(Number(draft.log_retention_days) || 14))),
        cf_graphql_enabled: draft.cf_graphql_enabled,
        cf_account_id: draft.cf_account_id.trim(),
        cf_zone_id: draft.cf_zone_id.trim(),
      };
      if (draft.cf_api_token.trim()) {
        payload.cf_api_token = draft.cf_api_token.trim();
      }
      const res = await api.settings.update(payload);
      if (res.settings) {
        setDraft(settingsToDraft(res.settings));
      }
      toast.success('系统配置已保存并立即生效');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存系统设置失败');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleUpdatePassword = async (e: FormEvent) => {
    e.preventDefault();
    if (!currentPassword || !newPassword) {
      toast.error('请填写当前密码与新密码');
      return;
    }
    if (newPassword.length < 8) {
      toast.error('新密码长度至少需要 8 位');
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error('两次输入的新密码不一致');
      return;
    }
    setSavingPassword(true);
    try {
      await api.auth.updatePassword({
        current_password: currentPassword,
        new_password: newPassword,
      });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      toast.success('管理员密码已更新，其余历史会话将自动失效');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '修改管理员密码失败');
    } finally {
      setSavingPassword(false);
    }
  };

  const handleCreateApiKey = async (e: FormEvent) => {
    e.preventDefault();
    if (!keyName.trim()) {
      toast.error('请为 API Key 指定一个易于辨识的名称');
      return;
    }
    setCreatingKey(true);
    try {
      const res = await api.auth.createApiKey({ name: keyName.trim(), role: keyRole });
      setKeyName('');
      setCreatedRawKey({ name: res.item.name, rawKey: res.raw_key });
      toast.success(`已创建 API Key“${res.item.name}”`);
      const list = await api.auth.listApiKeys();
      setApiKeys(list.items ?? []);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '创建 API Key 失败');
    } finally {
      setCreatingKey(false);
    }
  };

  const handleDeleteApiKey = async () => {
    if (!deleteKeyTarget) return;
    setDeletingKey(true);
    try {
      await api.auth.deleteApiKey(deleteKeyTarget.id);
      toast.success(`已吊销 API Key“${deleteKeyTarget.name}”`);
      setDeleteKeyTarget(null);
      const list = await api.auth.listApiKeys();
      setApiKeys(list.items ?? []);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '吊销 API Key 失败');
    } finally {
      setDeletingKey(false);
    }
  };

  const handleExportBackup = async () => {
    setExporting(true);
    try {
      const data = await api.settings.exportBackup();
      const json = JSON.stringify(data, null, 2);
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      a.href = url;
      a.download = `emby-proxy-backup-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast.success('备份文件已导出下载');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导出备份失败');
    } finally {
      setExporting(false);
    }
  };

  const handleFileUpload = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      setImportText(content);
      toast.info(`已载入备份文件：${file.name}`);
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleRequestImport = () => {
    if (!importText.trim()) {
      toast.error('请先上传备份文件或粘贴备份 JSON 内容');
      return;
    }
    try {
      JSON.parse(importText);
    } catch {
      toast.error('备份内容不是合法的 JSON 格式，请检查后重试');
      return;
    }
    setImportConfirmOpen(true);
  };

  const handleConfirmImport = async () => {
    setImporting(true);
    try {
      const parsed = JSON.parse(importText) as unknown;
      const res = await api.settings.importBackup(parsed);
      toast.success(
        `备份已恢复：源站 ${res.imported.sites} 个、调度规则 ${res.imported.routing_rules} 条`
      );
      setImportConfirmOpen(false);
      setImportText('');
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导入恢复失败');
    } finally {
      setImporting(false);
    }
  };

  const tabs: { id: SettingsTab; label: string; icon: typeof Shield }[] = [
    { id: 'security_policy', label: '防盗链与访问控制', icon: Shield },
    { id: 'worker_quota', label: '配额与缓存校准', icon: Cloud },
    { id: 'panel_auth', label: '密码与 API Key', icon: Lock },
    { id: 'backup', label: '备份与恢复', icon: DatabaseBackup },
  ];

  return (
    <div>
      <PageHeader
        title="安全与系统设置"
        description="管理全局四层防盗链策略、Cloudflare 免费版保护配额、面板凭证与配置备份"
        actions={
          <Button variant="secondary" size="sm" onClick={() => void loadAll()}>
            <RefreshCw className="h-3.5 w-3.5" />
            刷新配置
          </Button>
        }
      />

      {error && <ErrorBanner message={error} onRetry={() => void loadAll()} />}

      <div className="mb-6 flex flex-wrap gap-2">
        {tabs.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`inline-flex cursor-pointer items-center gap-2 rounded-xl border px-4 py-2 text-sm font-medium transition-all ${
              tab === id
                ? 'border-accent/40 bg-accent/14 text-accent'
                : 'border-line bg-card/70 text-ink-secondary hover:bg-hover hover:text-ink'
            }`}
          >
            <Icon className="h-4 w-4" />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {loading ? (
        <LoadingState label="正在加载系统设置…" />
      ) : (
        <>
          {/* 全局防盗链与访问控制 */}
          {tab === 'security_policy' && (
            <form onSubmit={(e) => void handleSaveSettings(e)} className="space-y-6">
              <Card className="space-y-5">
                <div>
                  <h2 className="text-base font-semibold text-ink">全局防盗链与访问控制</h2>
                  <p className="mt-0.5 text-xs text-ink-muted">
                    适用于所有未单独覆盖规则的 Emby 源站；原生播放器不携带 Referer 时默认放行
                  </p>
                </div>

                <Field
                  label="默认推流令牌 IP 绑定级别"
                  hint="同网段模式兼容蜂窝与家庭双栈波动，同时有效阻断跨地区外链盗播"
                >
                  <Select
                    value={draft.default_ip_binding}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        default_ip_binding: e.target.value as IpBindingMode,
                      })
                    }
                  >
                    <option value="subnet">同网段绑定 (/24, /48 · 推荐)</option>
                    <option value="strict">严格单 IP 绑定 (/32, /128)</option>
                    <option value="off">关闭 IP 绑定</option>
                  </Select>
                </Field>

                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <Field
                    label="全局 Referer / Origin 白名单"
                    hint="每行一个域名（支持 *.example.com），仅当请求携带 Referer 或 Origin 时校验"
                  >
                    <Textarea
                      placeholder={'*.example.com\napp.emby.media'}
                      value={draft.referer_whitelist}
                      onChange={(e) => setDraft({ ...draft, referer_whitelist: e.target.value })}
                      className="font-mono text-xs"
                    />
                  </Field>
                  <Field
                    label="下载器 User-Agent 拦截列表"
                    hint="每行一个关键词（不区分大小写），命中后直接拒绝推流"
                  >
                    <Textarea
                      placeholder={'aria2\nwget\ncurl\nIDM'}
                      value={draft.blocked_user_agents}
                      onChange={(e) =>
                        setDraft({ ...draft, blocked_user_agents: e.target.value })
                      }
                      className="font-mono text-xs"
                    />
                  </Field>
                </div>

                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  <Field label="IP / CIDR 白名单" hint="每行或逗号分隔，最高优先级放行">
                    <Textarea
                      placeholder="203.0.113.0/24"
                      value={draft.ip_whitelist}
                      onChange={(e) => setDraft({ ...draft, ip_whitelist: e.target.value })}
                      className="font-mono text-xs"
                    />
                  </Field>
                  <Field label="IP / CIDR 黑名单" hint="每行或逗号分隔，直接拒绝访问">
                    <Textarea
                      placeholder="198.51.100.0/24"
                      value={draft.ip_blacklist}
                      onChange={(e) => setDraft({ ...draft, ip_blacklist: e.target.value })}
                      className="font-mono text-xs"
                    />
                  </Field>
                  <Field
                    label="全局封锁国家/地区"
                    hint="逗号分隔 ISO 两位代码，例如 RU, KP"
                  >
                    <Textarea
                      placeholder="RU, KP"
                      value={draft.blocked_countries}
                      onChange={(e) =>
                        setDraft({ ...draft, blocked_countries: e.target.value })
                      }
                      className="font-mono text-xs"
                    />
                  </Field>
                </div>

                <div className="flex justify-end border-t border-line pt-4">
                  <Button type="submit" variant="primary" loading={savingSettings}>
                    <Save className="h-4 w-4" />
                    保存防盗链配置
                  </Button>
                </div>
              </Card>
            </form>
          )}

          {/* Worker 免费版安全配额与 CF GraphQL 校准 */}
          {tab === 'worker_quota' && (
            <form onSubmit={(e) => void handleSaveSettings(e)} className="space-y-6">
              <Card className="space-y-5">
                <div>
                  <h2 className="text-base font-semibold text-ink">
                    Cloudflare Workers 安全配额与缓存参数
                  </h2>
                  <p className="mt-0.5 text-xs text-ink-muted">
                    为免费版 Workers 设置日请求与月兜底流量硬保护，确保高负载下管理面板始终可用
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <Field
                    label="Worker 日请求安全上限（次/天）"
                    hint="CF 免费版限额为 100,000 次/天，建议保留 20% 缓冲设在 80,000"
                  >
                    <Input
                      type="number"
                      min={1000}
                      step={1000}
                      value={draft.worker_daily_req_limit}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          worker_daily_req_limit: Number(e.target.value) || 80000,
                        })
                      }
                    />
                  </Field>
                  <Field
                    label="Worker 月兜底流量上限（GB）"
                    hint="全节点耗尽切入 Workers 零拷贝兜底后的单月总流量上限"
                  >
                    <Input
                      type="number"
                      min={0}
                      step={10}
                      value={draft.worker_monthly_gb_limit}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          worker_monthly_gb_limit: Number(e.target.value) || 0,
                        })
                      }
                    />
                  </Field>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <Field
                    label="全局默认图片边缘缓存 TTL（秒）"
                    hint="未带 tag 参数的图片默认边缘缓存时长"
                  >
                    <Input
                      type="number"
                      min={60}
                      step={300}
                      value={draft.default_cache_ttl_sec}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          default_cache_ttl_sec: Number(e.target.value) || 86400,
                        })
                      }
                    />
                  </Field>
                  <Field
                    label="安全事件与审计日志保留天数"
                    hint="由 Cron 定时任务每日自动清理过期日志（1-90 天）"
                  >
                    <Input
                      type="number"
                      min={1}
                      max={90}
                      value={draft.log_retention_days}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          log_retention_days: Number(e.target.value) || 14,
                        })
                      }
                    />
                  </Field>
                </div>

                <div className="space-y-4 rounded-2xl border border-line bg-subtle/50 p-4">
                  <Switch
                    checked={draft.cf_graphql_enabled}
                    onChange={(v) => setDraft({ ...draft, cf_graphql_enabled: v })}
                    label="启用 Cloudflare GraphQL 账单校准（可选）"
                    description="定期通过 CF Analytics API 校准边缘实际请求数与缓存带宽"
                  />

                  {draft.cf_graphql_enabled && (
                    <div className="grid grid-cols-1 gap-4 pt-1 sm:grid-cols-3">
                      <Field label="Account ID">
                        <Input
                          placeholder="32 位十六进制 ID"
                          value={draft.cf_account_id}
                          onChange={(e) =>
                            setDraft({ ...draft, cf_account_id: e.target.value })
                          }
                          className="font-mono text-xs"
                        />
                      </Field>
                      <Field label="Zone ID">
                        <Input
                          placeholder="站点区域 ID"
                          value={draft.cf_zone_id}
                          onChange={(e) => setDraft({ ...draft, cf_zone_id: e.target.value })}
                          className="font-mono text-xs"
                        />
                      </Field>
                      <Field
                        label="Analytics API Token"
                        hint={
                          draft.cf_api_token_configured
                            ? '已配置 Token，留空表示保持原值不变'
                            : '需具备 Account Analytics:Read 权限'
                        }
                      >
                        <Input
                          type="password"
                          placeholder={draft.cf_api_token_configured ? '••••••••••••' : '输入 API Token'}
                          value={draft.cf_api_token}
                          onChange={(e) => setDraft({ ...draft, cf_api_token: e.target.value })}
                          className="font-mono text-xs"
                        />
                      </Field>
                    </div>
                  )}
                </div>

                <div className="flex justify-end border-t border-line pt-4">
                  <Button type="submit" variant="primary" loading={savingSettings}>
                    <Save className="h-4 w-4" />
                    保存配额与缓存设置
                  </Button>
                </div>
              </Card>
            </form>
          )}

          {/* 面板安全：密码修改与 API Key 管理 */}
          {tab === 'panel_auth' && (
            <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
              <Card className="xl:col-span-5">
                <div className="mb-4">
                  <h2 className="text-base font-semibold text-ink">修改管理员密码</h2>
                  <p className="mt-0.5 text-xs text-ink-muted">
                    采用 PBKDF2 加盐哈希存储，修改后会递增会话版本号使旧会话失效
                  </p>
                </div>

                <form onSubmit={(e) => void handleUpdatePassword(e)} className="space-y-4">
                  <Field label="当前密码" required>
                    <Input
                      type="password"
                      autoComplete="current-password"
                      value={currentPassword}
                      onChange={(e) => setCurrentPassword(e.target.value)}
                    />
                  </Field>
                  <Field label="新密码" required hint="建议至少 12 位并包含字母与数字">
                    <Input
                      type="password"
                      autoComplete="new-password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                    />
                  </Field>
                  <Field label="确认新密码" required>
                    <Input
                      type="password"
                      autoComplete="new-password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                    />
                  </Field>
                  <Button
                    type="submit"
                    variant="primary"
                    loading={savingPassword}
                    className="w-full"
                  >
                    <Lock className="h-4 w-4" />
                    更新管理员密码
                  </Button>
                </form>
              </Card>

              <Card className="space-y-5 xl:col-span-7">
                <div>
                  <h2 className="text-base font-semibold text-ink">API Key 管理</h2>
                  <p className="mt-0.5 text-xs text-ink-muted">
                    用于外部自动化脚本或监控探针通过 Authorization: Bearer 调用面板接口
                  </p>
                </div>

                <form
                  onSubmit={(e) => void handleCreateApiKey(e)}
                  className="flex flex-col gap-3 rounded-2xl border border-line bg-subtle/50 p-4 sm:flex-row sm:items-end"
                >
                  <div className="flex-1">
                    <Field label="密钥名称" required>
                      <Input
                        placeholder="例如：Prometheus 监控采集"
                        value={keyName}
                        onChange={(e) => setKeyName(e.target.value)}
                      />
                    </Field>
                  </div>
                  <div className="sm:w-36">
                    <Field label="权限角色">
                      <Select
                        value={keyRole}
                        onChange={(e) => setKeyRole(e.target.value as UserRole)}
                      >
                        <option value="readonly">只读 (readonly)</option>
                        <option value="admin">管理员 (admin)</option>
                      </Select>
                    </Field>
                  </div>
                  <Button type="submit" variant="primary" loading={creatingKey}>
                    <Plus className="h-4 w-4" />
                    创建 Key
                  </Button>
                </form>

                {apiKeys.length === 0 ? (
                  <EmptyState
                    title="暂未签发 API Key"
                    description="如需从脚本或外部系统读取数据，可在上方创建只读或管理员权限的 API Key。"
                  />
                ) : (
                  <div className="space-y-2.5">
                    {apiKeys.map((item) => (
                      <div
                        key={item.id}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-subtle/40 px-4 py-3 text-xs"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2">
                            <Key className="h-3.5 w-3.5 text-accent" />
                            <span className="font-medium text-ink">{item.name}</span>
                            <Badge tone={item.role === 'admin' ? 'warn' : 'muted'}>
                              {item.role === 'admin' ? '管理员' : '只读'}
                            </Badge>
                          </div>
                          <div className="text-ink-muted">
                            {item.key_prefix ? (
                              <span className="mr-3 font-mono">{item.key_prefix}…</span>
                            ) : null}
                            <span>创建于 {formatDateTime(item.created_at)}</span>
                            <span className="ml-3">
                              最近使用：{formatRelativeTime(item.last_used_at)}
                            </span>
                          </div>
                        </div>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="text-danger hover:bg-danger/10 hover:text-danger"
                          onClick={() => setDeleteKeyTarget(item)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          吊销
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            </div>
          )}

          {/* 备份与恢复 */}
          {tab === 'backup' && (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              <Card className="flex flex-col justify-between gap-5">
                <div className="space-y-2">
                  <h2 className="text-base font-semibold text-ink">导出配置备份</h2>
                  <p className="text-xs leading-relaxed text-ink-secondary">
                    导出当前所有 Emby 源站、地区预设调度规则、全局安全设置及节点元数据为单个 JSON 文件。出于安全原则，导出文件不包含各推流机的私密根密钥与管理员密码哈希。
                  </p>
                </div>
                <div>
                  <Button
                    variant="primary"
                    loading={exporting}
                    onClick={() => void handleExportBackup()}
                  >
                    <Download className="h-4 w-4" />
                    一键导出 JSON 备份
                  </Button>
                </div>
              </Card>

              <Card className="space-y-4">
                <div>
                  <h2 className="text-base font-semibold text-ink">导入恢复配置</h2>
                  <p className="mt-0.5 text-xs text-ink-secondary">
                    上传历史备份文件或直接粘贴 JSON 内容，导入将覆盖现有源站、调度规则与全局设置
                  </p>
                </div>

                <input
                  ref={fileInputRef}
                  type="file"
                  accept="application/json,.json"
                  onChange={handleFileUpload}
                  className="hidden"
                />

                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload className="h-3.5 w-3.5" />
                    选择本地 JSON 文件
                  </Button>
                  {importText && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setImportText('')}
                    >
                      清空内容
                    </Button>
                  )}
                </div>

                <Textarea
                  placeholder='粘贴备份 JSON 内容，例如 {"version": 1, "sites": [...], "routing_rules": [...], "settings": {...}}'
                  value={importText}
                  onChange={(e) => setImportText(e.target.value)}
                  className="min-h-[150px] font-mono text-xs"
                />

                <div className="flex justify-end">
                  <Button
                    variant="danger"
                    disabled={!importText.trim()}
                    onClick={handleRequestImport}
                  >
                    <DatabaseBackup className="h-4 w-4" />
                    覆盖并恢复配置
                  </Button>
                </div>
              </Card>
            </div>
          )}
        </>
      )}

      {/* 一次性展示新创建的 API Key 明文 */}
      <Modal
        open={Boolean(createdRawKey)}
        onClose={() => setCreatedRawKey(null)}
        title={`API Key 已生成 · ${createdRawKey?.name ?? ''}`}
        subtitle="明文 API Key 仅在此刻展示一次，关闭窗口后无法再次查看"
        maxWidth="max-w-lg"
        footer={
          <Button variant="primary" onClick={() => setCreatedRawKey(null)}>
            我已妥善保存
          </Button>
        }
      >
        {createdRawKey && (
          <div className="space-y-3 rounded-2xl border border-warn/30 bg-warn/10 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-warn">Bearer Token</span>
              <CopyButton
                text={createdRawKey.rawKey}
                label="复制 Key"
                onCopied={() => toast.success('API Key 已复制到剪贴板')}
              />
            </div>
            <pre className="overflow-x-auto rounded-xl bg-canvas/80 p-3 font-mono text-xs text-ink select-all">
              {createdRawKey.rawKey}
            </pre>
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteKeyTarget)}
        title="确认吊销 API Key"
        description={`确定要永久吊销 API Key“${deleteKeyTarget?.name ?? ''}”吗？使用该密钥的外部脚本将立即失去访问权限。`}
        confirmText="确认吊销"
        loading={deletingKey}
        onConfirm={handleDeleteApiKey}
        onClose={() => setDeleteKeyTarget(null)}
      />

      <ConfirmDialog
        open={importConfirmOpen}
        title="确认导入并覆盖当前配置"
        description="导入备份将覆盖当前的 Emby 源站、地区调度规则与全局安全参数，此操作不可撤销。建议在导入前先导出一份当前备份。"
        confirmText="确认覆盖恢复"
        loading={importing}
        onConfirm={handleConfirmImport}
        onClose={() => setImportConfirmOpen(false)}
      />
    </div>
  );
}
