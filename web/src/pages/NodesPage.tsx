import {
  AlertTriangle,
  Ban,
  Edit3,
  FileCode2,
  KeyRound,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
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
  QuotaBar,
  Select,
  Switch,
} from '../components/ui';
import { useToast } from '../contexts/ToastContext';
import type { BillingMode, NodeFormPayload, NodeItem } from '../types/api';
import {
  BILLING_MODE_LABELS,
  BYTES_PER_GB,
  bytesToGb,
  formatBytes,
  formatRelativeTime,
  NODE_STATUS_META,
  toBool,
} from '../utils/format';

interface NodeDraft {
  name: string;
  endpoint_url: string;
  region_tag: string;
  monthly_quota_gb: number;
  daily_quota_gb: number;
  quota_reset_day: number;
  billing_mode: BillingMode;
  warn_pct: number;
  cutoff_pct: number;
  weight: number;
  enabled: boolean;
}

const DEFAULT_DRAFT: NodeDraft = {
  name: '',
  endpoint_url: '',
  region_tag: 'HK',
  monthly_quota_gb: 1000,
  daily_quota_gb: 0,
  quota_reset_day: 1,
  billing_mode: 'egress',
  warn_pct: 80,
  cutoff_pct: 98,
  weight: 100,
  enabled: true,
};

function nodeToDraft(node: NodeItem): NodeDraft {
  return {
    name: node.name,
    endpoint_url: node.endpoint_url,
    region_tag: node.region_tag || '',
    monthly_quota_gb: bytesToGb(node.monthly_quota_bytes),
    daily_quota_gb: bytesToGb(node.daily_quota_bytes),
    quota_reset_day: Number(node.quota_reset_day || 1),
    billing_mode: node.billing_mode || 'egress',
    warn_pct: Number(node.warn_pct ?? 80),
    cutoff_pct: Number(node.cutoff_pct ?? 98),
    weight: Number(node.weight ?? 100),
    enabled: toBool(node.enabled),
  };
}

function normalizeEndpointUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  // 用户若只输入了域名或 域名:端口，自动补全 https:// 协议头
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

function draftToPayload(draft: NodeDraft): NodeFormPayload {
  return {
    name: draft.name.trim(),
    endpoint_url: normalizeEndpointUrl(draft.endpoint_url),
    region_tag: draft.region_tag.trim().toUpperCase(),
    monthly_quota_bytes: Math.max(0, Math.round((Number(draft.monthly_quota_gb) || 0) * BYTES_PER_GB)),
    daily_quota_bytes: Math.max(0, Math.round((Number(draft.daily_quota_gb) || 0) * BYTES_PER_GB)),
    quota_reset_day: Math.min(28, Math.max(1, Math.round(Number(draft.quota_reset_day) || 1))),
    billing_mode: draft.billing_mode,
    warn_pct: Math.min(100, Math.max(1, Math.round(Number(draft.warn_pct) || 80))),
    cutoff_pct: Math.min(100, Math.max(1, Math.round(Number(draft.cutoff_pct) || 98))),
    weight: Math.max(1, Math.round(Number(draft.weight) || 100)),
    enabled: draft.enabled,
  };
}

interface SecretRevealState {
  title: string;
  subtitle: string;
  raw_secret?: string;
  config_toml: string;
  install_cmd?: string;
}

/**
 * 反代推流机管理页：节点增删改、月流量配额监控、一次性密钥/配置下发、密钥轮换与令牌吊销。
 */
export function NodesPage() {
  const toast = useToast();
  const [nodes, setNodes] = useState<NodeItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingNode, setEditingNode] = useState<NodeItem | null>(null);
  const [draft, setDraft] = useState<NodeDraft>(DEFAULT_DRAFT);
  const [saving, setSaving] = useState(false);

  const [secretModal, setSecretModal] = useState<SecretRevealState | null>(null);

  const [rotateTarget, setRotateTarget] = useState<NodeItem | null>(null);
  const [graceHours, setGraceHours] = useState(24);
  const [resetTarget, setResetTarget] = useState<NodeItem | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<NodeItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<NodeItem | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [busyNodeId, setBusyNodeId] = useState<string | null>(null);

  const loadNodes = useCallback(async () => {
    setError(null);
    try {
      const res = await api.nodes.list();
      setNodes(res.items ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载推流机列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadNodes();
  }, [loadNodes]);

  const openCreateModal = () => {
    setEditingNode(null);
    setDraft(DEFAULT_DRAFT);
    setFormOpen(true);
  };

  const openEditModal = (node: NodeItem) => {
    setEditingNode(node);
    setDraft(nodeToDraft(node));
    setFormOpen(true);
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft.name.trim() || !draft.endpoint_url.trim()) {
      toast.error('请填写节点名称与访问端点 URL');
      return;
    }
    const payload = draftToPayload(draft);
    if (!payload.endpoint_url.startsWith('https://')) {
      toast.error('推流机对外访问地址必须使用 https:// 协议（如 https://node.example.com:2083）');
      return;
    }
    setSaving(true);
    try {
      if (editingNode) {
        await api.nodes.update(editingNode.id, payload);
        toast.success(`推流机“${payload.name}”已更新`);
        setFormOpen(false);
      } else {
        const res = await api.nodes.create(payload);
        toast.success(`推流机“${payload.name}”已创建，请立即保存专属密钥`);
        setFormOpen(false);
        setSecretModal({
          title: `节点凭据与部署配置 · ${res.item.name}`,
          subtitle: '节点根密钥仅在创建时展示一次，请妥善保存并通过环境变量注入到推流机',
          raw_secret: res.raw_secret,
          config_toml: res.config_toml,
          install_cmd: res.install_cmd,
        });
      }
      await loadNodes();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存推流机失败');
    } finally {
      setSaving(false);
    }
  };

  const handleViewConfig = async (node: NodeItem) => {
    setBusyNodeId(node.id);
    try {
      const res = await api.nodes.getConfig(node.id);
      setSecretModal({
        title: `托管模式配置模板 · ${node.name}`,
        subtitle: '出于安全原因，已有节点不再回显历史密钥；如需更换请使用“轮换密钥”',
        config_toml: res.config_toml,
        install_cmd: res.install_cmd,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '获取节点配置失败');
    } finally {
      setBusyNodeId(null);
    }
  };

  const handleConfirmRotate = async () => {
    if (!rotateTarget) return;
    setActionLoading(true);
    try {
      const res = await api.nodes.rotateSecret(rotateTarget.id, graceHours);
      const fallbackCmd =
        res.install_cmd ||
        `export EP_NODE_SECRET="${res.raw_secret}"\nsystemctl restart emby-proxy`;
      toast.success(`已为“${rotateTarget.name}”轮换密钥，旧密钥将在 ${graceHours} 小时后失效`);
      setRotateTarget(null);
      setSecretModal({
        title: `新密钥已生成 · ${res.item.name}`,
        subtitle: `过渡期内新旧密钥均可平滑验签（${graceHours} 小时），请尽快更新推流机上的 EP_NODE_SECRET`,
        raw_secret: res.raw_secret,
        config_toml: res.config_toml,
        install_cmd: fallbackCmd,
      });
      await loadNodes();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '密钥轮换失败');
    } finally {
      setActionLoading(false);
    }
  };

  const handleConfirmResetQuota = async () => {
    if (!resetTarget) return;
    setActionLoading(true);
    try {
      await api.nodes.resetQuota(resetTarget.id);
      toast.success(`已重置“${resetTarget.name}”本周期流量统计`);
      setResetTarget(null);
      await loadNodes();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '重置配额失败');
    } finally {
      setActionLoading(false);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokeTarget) return;
    setActionLoading(true);
    try {
      await api.nodes.revokeTokens(revokeTarget.id);
      toast.success(`已吊销“${revokeTarget.name}”此前签发的全部推流令牌`);
      setRevokeTarget(null);
      await loadNodes();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '吊销历史令牌失败');
    } finally {
      setActionLoading(false);
    }
  };

  const handleToggleEnabled = async (node: NodeItem) => {
    const nextEnabled = !toBool(node.enabled);
    setBusyNodeId(node.id);
    try {
      await api.nodes.update(node.id, { enabled: nextEnabled });
      toast.success(`推流机“${node.name}”已${nextEnabled ? '启用' : '停用'}`);
      await loadNodes();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '切换节点状态失败');
    } finally {
      setBusyNodeId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setActionLoading(true);
    try {
      await api.nodes.delete(deleteTarget.id);
      toast.success(`已删除推流机“${deleteTarget.name}”`);
      setDeleteTarget(null);
      await loadNodes();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除推流机失败');
    } finally {
      setActionLoading(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="反代推流机管理"
        description="统一纳管 Rust emby-proxy 托管节点，自动按月配额预警熔断并支持零停机密钥轮换"
        actions={
          <>
            <Button variant="secondary" size="sm" onClick={() => void loadNodes()}>
              <RefreshCw className="h-3.5 w-3.5" />
              刷新
            </Button>
            <Button variant="primary" size="sm" onClick={openCreateModal}>
              <Plus className="h-4 w-4" />
              新增推流机
            </Button>
          </>
        }
      />

      {error && <ErrorBanner message={error} onRetry={() => void loadNodes()} />}

      {loading ? (
        <LoadingState label="正在加载推流机列表…" />
      ) : nodes.length === 0 ? (
        <Card>
          <EmptyState
            title="还没有接入反代推流机"
            description="新增节点后将自动生成一机一密凭据、托管模式 config.toml 与一键部署命令；所有节点离线或配额耗尽时系统会自动切换 Workers 兜底。"
            action={
              <Button variant="primary" size="sm" onClick={openCreateModal}>
                <Plus className="h-4 w-4" />
                新增第一台推流机
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {nodes.map((node) => {
            const enabled = toBool(node.enabled);
            const statusMeta = NODE_STATUS_META[node.status] ?? {
              label: node.status,
              tone: 'muted' as const,
            };
            const quotaPct =
              node.monthly_quota_bytes > 0
                ? (node.used_bytes_cycle / node.monthly_quota_bytes) * 100
                : 0;
            const todayStartSec = Math.floor(Date.now() / 1000 / 86400) * 86400;
            const usedToday =
              (node.day_start ?? 0) >= todayStartSec ? Number(node.used_bytes_today ?? 0) : 0;
            const dailyQuota = Number(node.daily_quota_bytes ?? 0);
            const dailyPct = dailyQuota > 0 ? (usedToday / dailyQuota) * 100 : 0;
            const isExhausted =
              node.status === 'exhausted' ||
              (node.monthly_quota_bytes > 0 && quotaPct >= (node.cutoff_pct || 98)) ||
              (dailyQuota > 0 && dailyPct >= (node.cutoff_pct || 98));
            const isWarn =
              !isExhausted &&
              ((node.monthly_quota_bytes > 0 && quotaPct >= (node.warn_pct || 80)) ||
                (dailyQuota > 0 && dailyPct >= (node.warn_pct || 80)));
            const isBusy = busyNodeId === node.id;

            return (
              <Card key={node.id} className="flex flex-col justify-between gap-4">
                <div className="space-y-3.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <Server className="h-4 w-4 shrink-0 text-accent" />
                        <h3 className="truncate text-base font-semibold text-ink">
                          {node.name}
                        </h3>
                        {node.region_tag && (
                          <span className="rounded-md bg-subtle px-2 py-0.5 font-mono text-[11px] text-ink-secondary">
                            {node.region_tag}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 truncate font-mono text-xs text-ink-muted">
                        {node.endpoint_url}
                      </p>
                    </div>
                    <Badge tone={statusMeta.tone} dot>
                      {statusMeta.label}
                    </Badge>
                  </div>

                  {/* 月配额可视化进度条 */}
                  <div className="space-y-2 rounded-xl border border-line bg-subtle/60 p-3.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-ink-muted">
                        周期配额（每月 {node.quota_reset_day} 日重置 ·{' '}
                        {BILLING_MODE_LABELS[node.billing_mode] ?? node.billing_mode}）
                      </span>
                      <span className="font-medium tabular-nums text-ink">
                        {quotaPct.toFixed(1)}%
                      </span>
                    </div>
                    <QuotaBar
                      used={node.used_bytes_cycle}
                      limit={node.monthly_quota_bytes}
                      warnPct={node.warn_pct}
                      cutoffPct={node.cutoff_pct}
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-secondary">
                      <span className="tabular-nums">
                        本月已用 {formatBytes(node.used_bytes_cycle)} / 上限{' '}
                        {node.monthly_quota_bytes > 0
                          ? formatBytes(node.monthly_quota_bytes)
                          : '不限'}
                      </span>
                      <span className="text-[11px] text-ink-muted">
                        预警 {node.warn_pct}% · 熔断 {node.cutoff_pct}%
                      </span>
                    </div>

                    {(dailyQuota > 0 || usedToday > 0) && (
                      <div className="space-y-1.5 border-t border-line/70 pt-2">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-ink-muted">今日流量（UTC 0 点重置）</span>
                          <span className="tabular-nums text-ink-secondary">
                            {formatBytes(usedToday)} /{' '}
                            {dailyQuota > 0
                              ? `${formatBytes(dailyQuota)} (${dailyPct.toFixed(1)}%)`
                              : '不限'}
                          </span>
                        </div>
                        {dailyQuota > 0 && (
                          <QuotaBar
                            used={usedToday}
                            limit={dailyQuota}
                            warnPct={node.warn_pct}
                            cutoffPct={node.cutoff_pct}
                          />
                        )}
                      </div>
                    )}

                    {isExhausted && (
                      <div className="flex items-center gap-1.5 rounded-lg bg-danger/12 px-2.5 py-1.5 text-xs text-danger">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                        <span>已触发流量熔断，新播放将自动跳过此节点并切换备选或 Workers 兜底</span>
                      </div>
                    )}
                    {isWarn && (
                      <div className="flex items-center gap-1.5 rounded-lg bg-warn/12 px-2.5 py-1.5 text-xs text-warn">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                        <span>配额已超过预警阈值，请关注流量水位</span>
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-3 gap-2 text-xs">
                    <div className="rounded-xl bg-subtle/50 px-3 py-2">
                      <div className="text-ink-muted">当前并发</div>
                      <div className="mt-0.5 font-semibold tabular-nums text-ink">
                        {node.active_conns} 连接
                      </div>
                    </div>
                    <div className="rounded-xl bg-subtle/50 px-3 py-2">
                      <div className="text-ink-muted">心跳延迟</div>
                      <div className="mt-0.5 font-semibold tabular-nums text-ink">
                        {node.last_rtt_ms !== null && node.last_rtt_ms !== undefined
                          ? `${Math.round(node.last_rtt_ms)} ms`
                          : '暂无'}
                      </div>
                    </div>
                    <div className="rounded-xl bg-subtle/50 px-3 py-2">
                      <div className="text-ink-muted">最近心跳</div>
                      <div className="mt-0.5 truncate font-medium text-ink">
                        {formatRelativeTime(node.last_heartbeat_at)}
                      </div>
                    </div>
                  </div>
                </div>

                {/* 快捷运维操作 */}
                <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3.5">
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={isBusy}
                    onClick={() => void handleViewConfig(node)}
                  >
                    <FileCode2 className="h-3.5 w-3.5" />
                    配置模板
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={isBusy}
                    onClick={() => {
                      setGraceHours(24);
                      setRotateTarget(node);
                    }}
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    轮换密钥
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={isBusy}
                    onClick={() => setResetTarget(node)}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    重置配额
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={isBusy}
                    onClick={() => setRevokeTarget(node)}
                  >
                    <Ban className="h-3.5 w-3.5" />
                    吊销令牌
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={isBusy}
                    onClick={() => openEditModal(node)}
                  >
                    <Edit3 className="h-3.5 w-3.5" />
                    编辑
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={isBusy}
                    onClick={() => void handleToggleEnabled(node)}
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
                    onClick={() => setDeleteTarget(node)}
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

      {/* 新增/编辑推流机弹窗 */}
      <Modal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        title={editingNode ? `编辑推流机 · ${editingNode.name}` : '新增反代推流机'}
        subtitle="推流机运行于受控 managed 模式，仅接受携带有效加密令牌的视频流请求"
        footer={
          <>
            <Button variant="secondary" onClick={() => setFormOpen(false)} disabled={saving}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={saving}
              onClick={(e) => void handleSave(e)}
            >
              {editingNode ? '保存修改' : '创建并生成密钥'}
            </Button>
          </>
        }
      >
        <form onSubmit={(e) => void handleSave(e)} className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="节点名称" required>
              <Input
                placeholder="例如：香港 BGP-01"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </Field>
            <Field label="区域标签" hint="用于在调度规则与面板中快速辨识，如 HK / JP / SG">
              <Input
                placeholder="HK"
                value={draft.region_tag}
                onChange={(e) => setDraft({ ...draft, region_tag: e.target.value })}
                className="font-mono uppercase"
              />
            </Field>
          </div>

          <Field
            label="节点对外访问地址"
            required
            hint="填写客户端拉取视频流所连接的 HTTPS 地址与端口，如 https://node-hk1.example.com:2083"
          >
            <Input
              placeholder="https://node-hk1.example.com:2083"
              value={draft.endpoint_url}
              onChange={(e) => setDraft({ ...draft, endpoint_url: e.target.value })}
              className="font-mono"
            />
          </Field>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="月配额（GB）" hint="0 表示不限制月流量">
              <Input
                type="number"
                min={0}
                step={10}
                value={draft.monthly_quota_gb}
                onChange={(e) =>
                  setDraft({ ...draft, monthly_quota_gb: Math.max(0, Number(e.target.value) || 0) })
                }
              />
            </Field>
            <Field label="日配额（GB）" hint="0 表示不限制日流量；达到熔断比例当日停止调度，次日自动恢复">
              <Input
                type="number"
                min={0}
                step={5}
                value={draft.daily_quota_gb}
                onChange={(e) =>
                  setDraft({ ...draft, daily_quota_gb: Math.max(0, Number(e.target.value) || 0) })
                }
              />
            </Field>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="账单重置日（1-28）" required>
              <Input
                type="number"
                min={1}
                max={28}
                value={draft.quota_reset_day}
                onChange={(e) =>
                  setDraft({ ...draft, quota_reset_day: Number(e.target.value) || 1 })
                }
              />
            </Field>
            <Field label="计费口径">
              <Select
                value={draft.billing_mode}
                onChange={(e) =>
                  setDraft({ ...draft, billing_mode: e.target.value as BillingMode })
                }
              >
                <option value="egress">仅计出站</option>
                <option value="bidirectional">双向流量累加</option>
                <option value="max">出入站取较大值</option>
              </Select>
            </Field>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <Field label="预警比例 (%)">
              <Input
                type="number"
                min={1}
                max={100}
                value={draft.warn_pct}
                onChange={(e) => setDraft({ ...draft, warn_pct: Number(e.target.value) || 80 })}
              />
            </Field>
            <Field label="熔断比例 (%)">
              <Input
                type="number"
                min={1}
                max={100}
                value={draft.cutoff_pct}
                onChange={(e) =>
                  setDraft({ ...draft, cutoff_pct: Number(e.target.value) || 98 })
                }
              />
            </Field>
            <Field label="调度权重" hint="加权轮询策略生效">
              <Input
                type="number"
                min={1}
                max={1000}
                value={draft.weight}
                onChange={(e) => setDraft({ ...draft, weight: Number(e.target.value) || 100 })}
              />
            </Field>
          </div>

          <Switch
            checked={draft.enabled}
            onChange={(v) => setDraft({ ...draft, enabled: v })}
            label="启用该推流机"
            description="停用后调度引擎不再向其分配新播放会话"
          />
        </form>
      </Modal>

      {/* 一次性密钥与配置展示弹窗 */}
      <Modal
        open={Boolean(secretModal)}
        onClose={() => setSecretModal(null)}
        title={secretModal?.title ?? ''}
        subtitle={secretModal?.subtitle}
        maxWidth="max-w-3xl"
        footer={
          <Button variant="primary" onClick={() => setSecretModal(null)}>
            我已妥善保存
          </Button>
        }
      >
        {secretModal && (
          <div className="space-y-5">
            {secretModal.raw_secret && (
              <div className="space-y-2 rounded-2xl border border-warn/30 bg-warn/10 p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-warn">
                    节点专属根密钥 (EP_NODE_SECRET · 仅展示一次)
                  </span>
                  <CopyButton
                    text={secretModal.raw_secret}
                    label="复制密钥"
                    onCopied={() => toast.success('节点根密钥已复制到剪贴板')}
                  />
                </div>
                <pre className="overflow-x-auto rounded-xl bg-canvas/80 p-3 font-mono text-xs text-ink select-all">
                  {secretModal.raw_secret}
                </pre>
              </div>
            )}

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-ink-secondary">
                  托管模式配置文件 (config.toml)
                </span>
                <CopyButton
                  text={secretModal.config_toml}
                  label="复制 config.toml"
                  onCopied={() => toast.success('config.toml 已复制到剪贴板')}
                />
              </div>
              <pre className="max-h-64 overflow-auto rounded-2xl border border-line bg-subtle p-4 font-mono text-xs leading-relaxed text-ink">
                {secretModal.config_toml}
              </pre>
            </div>

            {secretModal.install_cmd && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-ink-secondary">
                    Linux 一键安装 / 启动命令
                  </span>
                  <CopyButton
                    text={secretModal.install_cmd}
                    label="复制命令"
                    onCopied={() => toast.success('安装启动命令已复制到剪贴板')}
                  />
                </div>
                <pre className="max-h-48 overflow-auto rounded-2xl border border-line bg-subtle p-4 font-mono text-xs leading-relaxed text-ink">
                  {secretModal.install_cmd}
                </pre>
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* 密钥轮换确认弹窗 */}
      <ConfirmDialog
        open={Boolean(rotateTarget)}
        title="轮换推流机密钥"
        description={`将为“${rotateTarget?.name ?? ''}”生成全新根密钥。在设定的过渡期内，旧密钥与新密钥均可并行验证令牌与心跳，方便无感滚动更新。`}
        confirmText="生成新密钥"
        danger={false}
        loading={actionLoading}
        onConfirm={handleConfirmRotate}
        onClose={() => setRotateTarget(null)}
      >
        <Field label="旧密钥过渡保留时长（小时）" hint="建议设置为 12 至 48 小时，设为 0 则立即失效">
          <Input
            type="number"
            min={0}
            max={168}
            value={graceHours}
            onChange={(e) => setGraceHours(Math.max(0, Number(e.target.value) || 0))}
          />
        </Field>
      </ConfirmDialog>

      {/* 重置配额确认弹窗 */}
      <ConfirmDialog
        open={Boolean(resetTarget)}
        title="手动重置周期配额"
        description={`确定要将推流机“${resetTarget?.name ?? ''}”当前周期已用流量清零并解除熔断状态吗？操作将同步记录审计日志。`}
        confirmText="确认重置"
        loading={actionLoading}
        onConfirm={handleConfirmResetQuota}
        onClose={() => setResetTarget(null)}
      />

      {/* 吊销令牌确认弹窗 */}
      <ConfirmDialog
        open={Boolean(revokeTarget)}
        title="一键吊销历史推流令牌"
        description={`确定要立即吊销“${revokeTarget?.name ?? ''}”当前时间之前签发的全部视频推流令牌吗？正在该节点观影的客户端需要重新起播。`}
        confirmText="确认吊销"
        loading={actionLoading}
        onConfirm={handleConfirmRevoke}
        onClose={() => setRevokeTarget(null)}
      />

      {/* 删除节点确认弹窗 */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="确认删除推流机"
        description={`确定要永久删除推流机“${deleteTarget?.name ?? ''}”吗？请同时更新引用该节点的地区调度规则。`}
        confirmText="确认删除"
        loading={actionLoading}
        onConfirm={handleConfirmDelete}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
}
