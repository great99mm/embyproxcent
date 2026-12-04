import {
  CheckCircle2,
  Edit3,
  Globe,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  Server,
  Shield,
  Sparkles,
  Trash2,
  Wifi,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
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
import type {
  FallbackMode,
  IpBindingMode,
  NodeItem,
  SiteFormPayload,
  SiteItem,
  SiteTestResult,
} from '../types/api';
import {
  formatRelativeTime,
  IP_BINDING_LABELS,
  NODE_STATUS_META,
  parseSiteAntiHotlink,
  parseTextList,
  toBool,
} from '../utils/format';

type NodeScopeMode = 'all' | 'selected';

interface SiteDraft {
  name: string;
  host: string;
  upstream_url: string;
  insecure_tls: boolean;
  fallback_mode: FallbackMode;
  cache_enabled: boolean;
  cache_ttl_sec: number;
  node_scope: NodeScopeMode;
  allowed_node_ids: string[];
  ip_binding: IpBindingMode;
  referer_whitelist: string;
  blocked_countries: string;
  ip_whitelist: string;
  ip_blacklist: string;
  enabled: boolean;
}

const DEFAULT_DRAFT: SiteDraft = {
  name: '',
  host: '',
  upstream_url: '',
  insecure_tls: false,
  fallback_mode: 'worker',
  cache_enabled: true,
  cache_ttl_sec: 86400,
  node_scope: 'all',
  allowed_node_ids: [],
  ip_binding: 'subnet',
  referer_whitelist: '',
  blocked_countries: '',
  ip_whitelist: '',
  ip_blacklist: '',
  enabled: true,
};

function parseAllowedNodeIds(site: SiteItem): string[] | null {
  if (Array.isArray(site.allowed_node_ids)) return site.allowed_node_ids.map(String);
  if (site.allowed_node_ids === null) return null;
  if (typeof site.allowed_node_ids_json === 'string' && site.allowed_node_ids_json.trim()) {
    try {
      const parsed = JSON.parse(site.allowed_node_ids_json) as unknown;
      return Array.isArray(parsed) ? parsed.map(String) : null;
    } catch {
      return null;
    }
  }
  return null;
}

function siteToDraft(site: SiteItem): SiteDraft {
  const anti = parseSiteAntiHotlink(site);
  const allowed = parseAllowedNodeIds(site);
  return {
    name: site.name,
    host: site.host,
    upstream_url: site.upstream_url,
    insecure_tls: toBool(site.insecure_tls),
    fallback_mode: site.fallback_mode || 'worker',
    cache_enabled: toBool(site.cache_enabled),
    cache_ttl_sec: Number(site.cache_ttl_sec ?? 86400),
    node_scope: allowed === null ? 'all' : 'selected',
    allowed_node_ids: allowed ?? [],
    ip_binding: anti.ip_binding ?? 'subnet',
    referer_whitelist: (anti.referer_whitelist ?? []).join('\n'),
    blocked_countries: (anti.blocked_countries ?? []).join(', '),
    ip_whitelist: (anti.ip_whitelist ?? []).join('\n'),
    ip_blacklist: (anti.ip_blacklist ?? []).join('\n'),
    enabled: toBool(site.enabled),
  };
}

function draftToPayload(draft: SiteDraft): SiteFormPayload {
  return {
    name: draft.name.trim(),
    host: draft.host.trim().toLowerCase(),
    upstream_url: draft.upstream_url.trim(),
    insecure_tls: draft.insecure_tls,
    fallback_mode: draft.fallback_mode,
    cache_enabled: draft.cache_enabled,
    cache_ttl_sec: Math.max(60, Number(draft.cache_ttl_sec) || 86400),
    allowed_node_ids: draft.node_scope === 'all' ? null : draft.allowed_node_ids,
    antihotlink: {
      ip_binding: draft.ip_binding,
      referer_whitelist: parseTextList(draft.referer_whitelist),
      blocked_countries: parseTextList(draft.blocked_countries).map((c) => c.toUpperCase()),
      ip_whitelist: parseTextList(draft.ip_whitelist),
      ip_blacklist: parseTextList(draft.ip_blacklist),
    },
    enabled: draft.enabled,
  };
}

/**
 * Emby 源站管理页：管理独立一级子域名源站、缓存与防盗链策略，并提供连通性测试与一键清缓存。
 */
export function SitesPage() {
  const toast = useToast();
  const [sites, setSites] = useState<SiteItem[]>([]);
  const [nodes, setNodes] = useState<NodeItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingSite, setEditingSite] = useState<SiteItem | null>(null);
  const [draft, setDraft] = useState<SiteDraft>(DEFAULT_DRAFT);
  const [saving, setSaving] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<SiteItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [busySiteId, setBusySiteId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, SiteTestResult>>({});

  const loadSites = useCallback(async () => {
    setError(null);
    try {
      const [sitesRes, nodesRes] = await Promise.all([api.sites.list(), api.nodes.list()]);
      setSites(sitesRes.items ?? []);
      setNodes(nodesRes.items ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载源站列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSites();
  }, [loadSites]);

  const openCreateModal = () => {
    setEditingSite(null);
    setDraft(DEFAULT_DRAFT);
    setModalOpen(true);
  };

  const openEditModal = (site: SiteItem) => {
    setEditingSite(site);
    setDraft(siteToDraft(site));
    setModalOpen(true);
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft.name.trim() || !draft.host.trim() || !draft.upstream_url.trim()) {
      toast.error('请完整填写站点名称、访问子域名与上游地址');
      return;
    }
    setSaving(true);
    try {
      const payload = draftToPayload(draft);
      if (editingSite) {
        await api.sites.update(editingSite.id, payload);
        toast.success(`源站“${payload.name}”已更新`);
      } else {
        await api.sites.create(payload);
        toast.success(`源站“${payload.name}”已创建`);
      }
      setModalOpen(false);
      await loadSites();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存源站失败');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (site: SiteItem) => {
    setBusySiteId(site.id);
    try {
      const result = await api.sites.test(site.id);
      setTestResults((prev) => ({ ...prev, [site.id]: result }));
      if (result.reachable) {
        toast.success(
          `${site.name} 连通正常（${result.latency_ms} ms${
            result.server_name ? ` · ${result.server_name}` : ''
          }）`
        );
      } else {
        toast.error(`${site.name} 连通测试失败：${result.error || '上游无响应'}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '源站连通测试失败');
    } finally {
      setBusySiteId(null);
    }
  };

  const handlePurgeCache = async (site: SiteItem) => {
    setBusySiteId(site.id);
    try {
      const res = await api.sites.purgeCache(site.id);
      toast.success(`已刷新“${site.name}”图片边缘缓存（版本 v${res.cache_version}）`);
      await loadSites();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '刷新缓存失败');
    } finally {
      setBusySiteId(null);
    }
  };

  const handleToggleEnabled = async (site: SiteItem) => {
    const nextEnabled = !toBool(site.enabled);
    setBusySiteId(site.id);
    try {
      await api.sites.update(site.id, { enabled: nextEnabled });
      toast.success(`源站“${site.name}”已${nextEnabled ? '启用' : '停用'}`);
      await loadSites();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '切换源站状态失败');
    } finally {
      setBusySiteId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.sites.delete(deleteTarget.id);
      toast.success(`已删除源站“${deleteTarget.name}”`);
      setDeleteTarget(null);
      await loadSites();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除源站失败');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="Emby 源站管理"
        description="为每个 Emby 源站分配独立一级子域名，独立控制图片边缘缓存、防盗链与全节点耗尽兜底行为"
        actions={
          <>
            <Button variant="secondary" size="sm" onClick={() => void loadSites()}>
              <RefreshCw className="h-3.5 w-3.5" />
              刷新
            </Button>
            <Button variant="primary" size="sm" onClick={openCreateModal}>
              <Plus className="h-4 w-4" />
              新增源站
            </Button>
          </>
        }
      />

      {error && <ErrorBanner message={error} onRetry={() => void loadSites()} />}

      {loading ? (
        <LoadingState label="正在加载源站列表…" />
      ) : sites.length === 0 ? (
        <Card>
          <EmptyState
            title="尚未配置任何 Emby 源站"
            description="添加第一个独立一级子域名（例如 emby1.example.com），网关 Worker 将自动接管其元数据、图片缓存与视频推流调度。"
            action={
              <Button variant="primary" size="sm" onClick={openCreateModal}>
                <Plus className="h-4 w-4" />
                新增第一个源站
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {sites.map((site) => {
            const enabled = toBool(site.enabled);
            const cacheOn = toBool(site.cache_enabled);
            const anti = parseSiteAntiHotlink(site);
            const testResult = testResults[site.id];
            const isBusy = busySiteId === site.id;

            return (
              <Card key={site.id} className="flex flex-col justify-between gap-4">
                <div className="space-y-3.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <Globe className="h-4 w-4 shrink-0 text-accent" />
                        <h3 className="truncate text-base font-semibold text-ink">
                          {site.name}
                        </h3>
                      </div>
                      <p className="mt-1 truncate font-mono text-xs text-accent">
                        https://{site.host}
                      </p>
                    </div>
                    <Badge tone={enabled ? 'ok' : 'muted'} dot>
                      {enabled ? '运行中' : '已停用'}
                    </Badge>
                  </div>

                  <div className="space-y-2 rounded-xl border border-line bg-subtle/60 p-3 text-xs">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-ink-muted">上游地址</span>
                      <span className="truncate font-mono text-ink-secondary">
                        {site.upstream_url}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-ink-muted">图片缓存</span>
                      <span className="text-ink-secondary">
                        {cacheOn
                          ? `开启 · TTL ${Math.round((site.cache_ttl_sec || 86400) / 3600)}h · v${site.cache_version || 1}`
                          : '已关闭'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-ink-muted">防盗链策略</span>
                      <span className="text-ink-secondary">
                        {IP_BINDING_LABELS[anti.ip_binding ?? 'subnet']}
                        {(anti.referer_whitelist?.length ?? 0) > 0
                          ? ` · Referer 白名单(${anti.referer_whitelist?.length})`
                          : ''}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-ink-muted">推流机范围</span>
                      <span className="truncate text-ink-secondary">
                        {(() => {
                          const allowed = parseAllowedNodeIds(site);
                          if (allowed === null) return '全部推流机可用';
                          if (allowed.length === 0) return '仅走兜底（未勾选节点）';
                          const names = allowed.map(
                            (id) => nodes.find((n) => n.id === id)?.name ?? id.slice(0, 8)
                          );
                          return `指定 ${allowed.length} 台 · ${names.slice(0, 2).join('、')}${names.length > 2 ? '…' : ''}`;
                        })()}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-ink-muted">耗尽兜底</span>
                      <span className="text-ink-secondary">
                        {site.fallback_mode === 'reject'
                          ? '拒绝播放 (503)'
                          : 'CF Workers 默认兜底'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-ink-muted">最近播放</span>
                      <span className="text-ink-secondary">
                        {formatRelativeTime(site.last_play_at)}
                      </span>
                    </div>
                  </div>

                  {testResult && (
                    <div
                      className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${
                        testResult.reachable
                          ? 'border-ok/30 bg-ok/10 text-ok'
                          : 'border-danger/30 bg-danger/10 text-danger'
                      }`}
                    >
                      <div className="flex items-center gap-2 truncate">
                        {testResult.reachable ? (
                          <CheckCircle2 className="h-4 w-4 shrink-0" />
                        ) : (
                          <XCircle className="h-4 w-4 shrink-0" />
                        )}
                        <span className="truncate">
                          {testResult.reachable
                            ? `连通成功${testResult.server_name ? ` · ${testResult.server_name}` : ''}`
                            : testResult.error || '源站不可达'}
                        </span>
                      </div>
                      <span className="shrink-0 font-mono tabular-nums">
                        {testResult.latency_ms} ms
                      </span>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3.5">
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={isBusy}
                    onClick={() => void handleTest(site)}
                  >
                    <Wifi className="h-3.5 w-3.5" />
                    连通测试
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={isBusy}
                    onClick={() => void handlePurgeCache(site)}
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    刷新缓存
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={isBusy}
                    onClick={() => openEditModal(site)}
                  >
                    <Edit3 className="h-3.5 w-3.5" />
                    编辑
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={isBusy}
                    onClick={() => void handleToggleEnabled(site)}
                  >
                    {enabled ? (
                      <>
                        <PauseCircle className="h-3.5 w-3.5" />
                        停用
                      </>
                    ) : (
                      <>
                        <PlayCircle className="h-3.5 w-3.5" />
                        启用
                      </>
                    )}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={isBusy}
                    className="ml-auto text-danger hover:bg-danger/10 hover:text-danger"
                    onClick={() => setDeleteTarget(site)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    删除
                  </Button>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {/* 新增/编辑源站弹窗 */}
      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingSite ? `编辑源站 · ${editingSite.name}` : '新增 Emby 源站'}
        subtitle="每个源站绑定独立一级子域名，网关自动隔离站点路由与边缘图片缓存"
        footer={
          <>
            <Button variant="secondary" onClick={() => setModalOpen(false)} disabled={saving}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={saving}
              onClick={(e) => void handleSave(e)}
            >
              {editingSite ? '保存修改' : '创建源站'}
            </Button>
          </>
        }
      >
        <form onSubmit={(e) => void handleSave(e)} className="space-y-5">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="源站名称" required>
              <Input
                placeholder="例如：主力片库"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </Field>
            <Field
              label="访问一级子域名"
              required
              hint="需符合 Cloudflare 免费版 Universal SSL 规范（*.example.com，请勿使用二级子域名）"
            >
              <Input
                placeholder="emby1.example.com"
                value={draft.host}
                onChange={(e) => setDraft({ ...draft, host: e.target.value })}
                className="font-mono"
              />
            </Field>
          </div>

          <Field
            label="Emby 上游源站 URL"
            required
            hint="填写源站完整协议、地址与端口，如 https://origin.example.com:8920"
          >
            <Input
              placeholder="https://origin-emby.example.com:8920"
              value={draft.upstream_url}
              onChange={(e) => setDraft({ ...draft, upstream_url: e.target.value })}
              className="font-mono"
            />
          </Field>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="全节点耗尽兜底模式">
              <Select
                value={draft.fallback_mode}
                onChange={(e) =>
                  setDraft({ ...draft, fallback_mode: e.target.value as FallbackMode })
                }
              >
                <option value="worker">默认 CF Workers 零拷贝兜底</option>
                <option value="reject">拒绝播放（返回 503）</option>
              </Select>
            </Field>

            <Field label="图片边缘缓存 TTL（秒）" hint="无 tag 图片默认缓存 86400 秒（24 小时）">
              <Input
                type="number"
                min={60}
                step={60}
                value={draft.cache_ttl_sec}
                onChange={(e) =>
                  setDraft({ ...draft, cache_ttl_sec: Number(e.target.value) || 0 })
                }
              />
            </Field>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Switch
              checked={draft.cache_enabled}
              onChange={(v) => setDraft({ ...draft, cache_enabled: v })}
              label="启用图片边缘缓存"
              description="归一化海报/剧照缓存键，跨用户共享命中"
            />
            <Switch
              checked={draft.insecure_tls}
              onChange={(v) => setDraft({ ...draft, insecure_tls: v })}
              label="允许自签 TLS 证书"
              description="仅当源站使用自签或过期证书时开启"
            />
          </div>

          <div className="space-y-3.5 rounded-2xl border border-line bg-subtle/50 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-medium text-ink">
                <Server className="h-4 w-4 text-accent" />
                <span>该源站可用推流机范围</span>
              </div>
              <div className="inline-flex rounded-xl border border-line bg-canvas/60 p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setDraft({ ...draft, node_scope: 'all' })}
                  className={`cursor-pointer rounded-lg px-3 py-1 font-medium transition-colors ${
                    draft.node_scope === 'all'
                      ? 'bg-accent text-white'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  全部可用
                </button>
                <button
                  type="button"
                  onClick={() => setDraft({ ...draft, node_scope: 'selected' })}
                  className={`cursor-pointer rounded-lg px-3 py-1 font-medium transition-colors ${
                    draft.node_scope === 'selected'
                      ? 'bg-accent text-white'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  仅限勾选推流机
                </button>
              </div>
            </div>

            {draft.node_scope === 'all' ? (
              <p className="text-xs text-ink-muted">
                允许调度集群内所有在线且未耗尽的推流机（仍遵循地区预设规则与流量熔断）
              </p>
            ) : nodes.length === 0 ? (
              <p className="text-xs text-ink-muted">
                当前尚未添加任何推流机；不勾选节点时将直接触发本源站的耗尽兜底策略
              </p>
            ) : (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between text-xs text-ink-muted">
                  <span>
                    已勾选 <strong className="text-ink">{draft.allowed_node_ids.length}</strong> /{' '}
                    {nodes.length} 台推流机（未勾选节点不会被该源站调度）
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setDraft({ ...draft, allowed_node_ids: nodes.map((n) => n.id) })
                      }
                      className="cursor-pointer text-accent hover:underline"
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      onClick={() => setDraft({ ...draft, allowed_node_ids: [] })}
                      className="cursor-pointer text-ink-secondary hover:text-ink"
                    >
                      清空
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {nodes.map((node) => {
                    const checked = draft.allowed_node_ids.includes(node.id);
                    const statusMeta = NODE_STATUS_META[node.status] ?? {
                      label: node.status,
                      tone: 'muted' as const,
                    };
                    return (
                      <label
                        key={node.id}
                        className={`flex cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs transition-colors ${
                          checked
                            ? 'border-accent/50 bg-accent/12 text-ink'
                            : 'border-line bg-elevated/60 text-ink-secondary hover:bg-hover'
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              const next = checked
                                ? draft.allowed_node_ids.filter((id) => id !== node.id)
                                : [...draft.allowed_node_ids, node.id];
                              setDraft({ ...draft, allowed_node_ids: next });
                            }}
                            className="h-3.5 w-3.5 accent-accent"
                          />
                          <span className="truncate font-medium text-ink">{node.name}</span>
                          {node.region_tag && (
                            <span className="rounded bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
                              {node.region_tag}
                            </span>
                          )}
                        </div>
                        <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <div className="space-y-4 rounded-2xl border border-line bg-subtle/50 p-4">
            <div className="flex items-center gap-2 text-sm font-medium text-ink">
              <Shield className="h-4 w-4 text-accent" />
              <span>单站点防盗链策略覆盖</span>
            </div>

            <Field
              label="推流令牌 IP 绑定模式"
              hint="推荐保持同网段，兼顾防分享盗链与移动网络切 IP 兼容性"
            >
              <Select
                value={draft.ip_binding}
                onChange={(e) =>
                  setDraft({ ...draft, ip_binding: e.target.value as IpBindingMode })
                }
              >
                <option value="subnet">同网段绑定 (/24, /48 · 推荐)</option>
                <option value="strict">严格单 IP 绑定 (/32, /128)</option>
                <option value="off">关闭 IP 绑定</option>
              </Select>
            </Field>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field
                label="Referer / Origin 白名单"
                hint="每行一个域名，支持 *.example.com（不影响原生播放器）"
              >
                <Textarea
                  placeholder={'emby1.example.com\n*.example.com'}
                  value={draft.referer_whitelist}
                  onChange={(e) => setDraft({ ...draft, referer_whitelist: e.target.value })}
                  className="font-mono text-xs"
                />
              </Field>
              <Field
                label="国家/地区封锁覆盖"
                hint="逗号分隔 ISO 两位国家码，如 RU, KP（留空沿用全局）"
              >
                <Textarea
                  placeholder="RU, KP"
                  value={draft.blocked_countries}
                  onChange={(e) => setDraft({ ...draft, blocked_countries: e.target.value })}
                  className="font-mono text-xs"
                />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="单站点 IP/CIDR 白名单" hint="每行或逗号分隔，优先放行">
                <Textarea
                  placeholder="203.0.113.0/24"
                  value={draft.ip_whitelist}
                  onChange={(e) => setDraft({ ...draft, ip_whitelist: e.target.value })}
                  className="font-mono text-xs"
                />
              </Field>
              <Field label="单站点 IP/CIDR 黑名单" hint="每行或逗号分隔，直接拦截">
                <Textarea
                  placeholder="198.51.100.12"
                  value={draft.ip_blacklist}
                  onChange={(e) => setDraft({ ...draft, ip_blacklist: e.target.value })}
                  className="font-mono text-xs"
                />
              </Field>
            </div>
          </div>

          <Switch
            checked={draft.enabled}
            onChange={(v) => setDraft({ ...draft, enabled: v })}
            label="启用该 Emby 源站"
            description="停用后通过该子域名进入的客户端请求将被拒绝"
          />
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="确认删除 Emby 源站"
        description={`确定要永久删除源站“${deleteTarget?.name ?? ''}”（${deleteTarget?.host ?? ''}）吗？删除后该子域名将立即停止反代服务。`}
        confirmText="确认删除"
        loading={deleting}
        onConfirm={handleConfirmDelete}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
}
