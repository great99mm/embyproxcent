import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  Cloud,
  Compass,
  Edit3,
  Play,
  Plus,
  RefreshCw,
  Route,
  Server,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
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
} from '../components/ui';
import { useToast } from '../contexts/ToastContext';
import type {
  NodeItem,
  RoutingRuleItem,
  RoutingRulePayload,
  RoutingStrategy,
  SimulateRoutingResponse,
  SiteItem,
} from '../types/api';
import {
  CN_CARRIER_ASN_PRESETS,
  COUNTRY_PRESETS,
  parseRuleNodeIds,
  parseTextList,
  ROUTING_STRATEGY_LABELS,
  toBool,
} from '../utils/format';

interface RuleDraft {
  name: string;
  site_id: string;
  priority: number;
  match_country: string;
  match_region: string;
  match_asns: string;
  primary_node_ids: string[];
  fallback_node_ids: string[];
  strategy: RoutingStrategy;
  enabled: boolean;
}

const DEFAULT_DRAFT: RuleDraft = {
  name: '',
  site_id: '',
  priority: 100,
  match_country: 'CN',
  match_region: '',
  match_asns: '',
  primary_node_ids: [],
  fallback_node_ids: [],
  strategy: 'priority',
  enabled: true,
};

function ruleToDraft(rule: RoutingRuleItem): RuleDraft {
  return {
    name: rule.name,
    site_id: rule.site_id ?? '',
    priority: Number(rule.priority ?? 100),
    match_country: rule.match_country ?? '',
    match_region: rule.match_region ?? '',
    match_asns: rule.match_asns ?? '',
    primary_node_ids: parseRuleNodeIds(rule, 'primary'),
    fallback_node_ids: parseRuleNodeIds(rule, 'fallback'),
    strategy: rule.strategy || 'priority',
    enabled: toBool(rule.enabled),
  };
}

/** 可排序推流机池选择器 */
function OrderedNodePoolPicker({
  label,
  hint,
  nodes,
  selectedIds,
  onChange,
}: {
  label: string;
  hint: string;
  nodes: NodeItem[];
  selectedIds: string[];
  onChange: (next: string[]) => void;
}) {
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const unselected = nodes.filter((n) => !selectedIds.includes(n.id));

  const move = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= selectedIds.length) return;
    const copy = [...selectedIds];
    [copy[idx], copy[target]] = [copy[target], copy[idx]];
    onChange(copy);
  };

  const remove = (id: string) => {
    onChange(selectedIds.filter((item) => item !== id));
  };

  const add = (id: string) => {
    if (!selectedIds.includes(id)) {
      onChange([...selectedIds, id]);
    }
  };

  return (
    <div className="space-y-2 rounded-2xl border border-line bg-subtle/40 p-3.5">
      <div>
        <div className="text-xs font-medium text-ink">{label}</div>
        <p className="mt-0.5 text-[11px] text-ink-muted">{hint}</p>
      </div>

      {selectedIds.length === 0 ? (
        <div className="rounded-xl border border-dashed border-line px-3 py-2.5 text-xs text-ink-muted">
          尚未选择推流机，请从下方点击添加
        </div>
      ) : (
        <div className="space-y-1.5">
          {selectedIds.map((id, idx) => {
            const node = nodeMap.get(id);
            return (
              <div
                key={id}
                className="flex items-center justify-between gap-2 rounded-xl border border-line bg-elevated/80 px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-accent/15 font-mono text-[11px] font-semibold text-accent">
                    {idx + 1}
                  </span>
                  <span className="truncate font-medium text-ink">
                    {node ? node.name : id}
                  </span>
                  {node?.region_tag && (
                    <span className="rounded bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-ink-secondary">
                      {node.region_tag}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => move(idx, -1)}
                    className="rounded-lg p-1 text-ink-secondary hover:bg-hover hover:text-ink disabled:opacity-30"
                    aria-label="上移"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === selectedIds.length - 1}
                    onClick={() => move(idx, 1)}
                    className="rounded-lg p-1 text-ink-secondary hover:bg-hover hover:text-ink disabled:opacity-30"
                    aria-label="下移"
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => remove(id)}
                    className="rounded-lg p-1 text-ink-muted hover:bg-danger/12 hover:text-danger"
                    aria-label="移除"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {unselected.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-1">
          {unselected.map((node) => (
            <button
              key={node.id}
              type="button"
              onClick={() => add(node.id)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-line bg-subtle px-2.5 py-1 text-xs text-ink-secondary transition-colors hover:border-accent/40 hover:bg-accent/10 hover:text-ink"
            >
              <Plus className="h-3 w-3 text-accent" />
              <span>{node.name}</span>
              {node.region_tag && (
                <span className="font-mono text-[10px] text-ink-muted">
                  ({node.region_tag})
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 地区预设调度页：管理国家/省份/三大运营商 ASN 规则，并提供实时可视化调度模拟测试器。
 */
export function RoutingPage() {
  const toast = useToast();
  const [rules, setRules] = useState<RoutingRuleItem[]>([]);
  const [sites, setSites] = useState<SiteItem[]>([]);
  const [nodes, setNodes] = useState<NodeItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<RoutingRuleItem | null>(null);
  const [draft, setDraft] = useState<RuleDraft>(DEFAULT_DRAFT);
  const [saving, setSaving] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<RoutingRuleItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  // 调度模拟器状态
  const [simSiteId, setSimSiteId] = useState('');
  const [simCountry, setSimCountry] = useState('CN');
  const [simRegion, setSimRegion] = useState('');
  const [simAsn, setSimAsn] = useState('4134');
  const [simulating, setSimulating] = useState(false);
  const [simResult, setSimResult] = useState<SimulateRoutingResponse | null>(null);

  const loadAll = useCallback(async () => {
    setError(null);
    try {
      const [rulesRes, sitesRes, nodesRes] = await Promise.all([
        api.routingRules.list(),
        api.sites.list(),
        api.nodes.list(),
      ]);
      const sorted = [...(rulesRes.items ?? [])].sort((a, b) => {
        const aSite = a.site_id ? 0 : 1;
        const bSite = b.site_id ? 0 : 1;
        if (aSite !== bSite) return aSite - bSite;
        return (a.priority ?? 100) - (b.priority ?? 100);
      });
      setRules(sorted);
      setSites(sitesRes.items ?? []);
      setNodes(nodesRes.items ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载调度规则失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const siteMap = useMemo(() => new Map(sites.map((s) => [s.id, s])), [sites]);
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const openCreateModal = () => {
    setEditingRule(null);
    setDraft(DEFAULT_DRAFT);
    setModalOpen(true);
  };

  const openEditModal = (rule: RoutingRuleItem) => {
    setEditingRule(rule);
    setDraft(ruleToDraft(rule));
    setModalOpen(true);
  };

  const toggleCarrierAsns = (asns: readonly string[]) => {
    const current = parseTextList(draft.match_asns);
    const allPresent = asns.every((a) => current.includes(a));
    const next = allPresent
      ? current.filter((a) => !asns.includes(a))
      : Array.from(new Set([...current, ...asns]));
    setDraft({ ...draft, match_asns: next.join(',') });
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft.name.trim()) {
      toast.error('请填写调度规则名称');
      return;
    }
    if (draft.primary_node_ids.length === 0) {
      toast.error('请至少为优先推流机池选择一台节点');
      return;
    }
    const payload: RoutingRulePayload = {
      site_id: draft.site_id ? draft.site_id : null,
      name: draft.name.trim(),
      priority: Math.max(1, Math.round(Number(draft.priority) || 100)),
      match_country: draft.match_country.trim().toUpperCase(),
      match_region: draft.match_region.trim().toUpperCase(),
      match_asns: parseTextList(draft.match_asns).join(','),
      primary_node_ids: draft.primary_node_ids,
      fallback_node_ids: draft.fallback_node_ids,
      strategy: draft.strategy,
      enabled: draft.enabled,
    };

    setSaving(true);
    try {
      if (editingRule) {
        await api.routingRules.update(editingRule.id, payload);
        toast.success(`调度规则“${payload.name}”已更新`);
      } else {
        await api.routingRules.create(payload);
        toast.success(`调度规则“${payload.name}”已创建`);
      }
      setModalOpen(false);
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存调度规则失败');
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.routingRules.delete(deleteTarget.id);
      toast.success(`已删除调度规则“${deleteTarget.name}”`);
      setDeleteTarget(null);
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除规则失败');
    } finally {
      setDeleting(false);
    }
  };

  const handleSimulate = async (e: FormEvent) => {
    e.preventDefault();
    if (!simCountry.trim()) {
      toast.error('请输入国家码（如 CN、HK、US）');
      return;
    }
    setSimulating(true);
    try {
      const asnNum = simAsn.trim() ? Number(simAsn.trim()) : undefined;
      const res = await api.routingRules.simulate({
        site_id: simSiteId || undefined,
        country: simCountry.trim().toUpperCase(),
        region: simRegion.trim() ? simRegion.trim().toUpperCase() : undefined,
        asn: asnNum && Number.isFinite(asnNum) ? asnNum : undefined,
      });
      setSimResult(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '模拟调度测试失败');
    } finally {
      setSimulating(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="地区预设调度"
        description="基于 Cloudflare 边缘地理位置与运营商 ASN 自动匹配最优推流机，站点级规则优先于全局规则"
        actions={
          <>
            <Button variant="secondary" size="sm" onClick={() => void loadAll()}>
              <RefreshCw className="h-3.5 w-3.5" />
              刷新
            </Button>
            <Button variant="primary" size="sm" onClick={openCreateModal}>
              <Plus className="h-4 w-4" />
              新增规则
            </Button>
          </>
        }
      />

      {error && <ErrorBanner message={error} onRetry={() => void loadAll()} />}

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        {/* 左侧规则列表 */}
        <div className="space-y-4 xl:col-span-7">
          {loading ? (
            <LoadingState label="正在加载地区调度规则…" />
          ) : rules.length === 0 ? (
            <Card>
              <EmptyState
                title="尚未配置地区预设规则"
                description="未命中自定义规则时，网关会自动从全局在线推流池中调度；配置运营商与地区规则可显著降低跨网延迟。"
                action={
                  <Button variant="primary" size="sm" onClick={openCreateModal}>
                    <Plus className="h-4 w-4" />
                    创建第一条规则
                  </Button>
                }
              />
            </Card>
          ) : (
            rules.map((rule) => {
              const primaryIds = parseRuleNodeIds(rule, 'primary');
              const fallbackIds = parseRuleNodeIds(rule, 'fallback');
              const enabled = toBool(rule.enabled);
              const site = rule.site_id ? siteMap.get(rule.site_id) : null;

              return (
                <Card key={rule.id} className="space-y-3.5">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded-lg bg-accent/15 px-2 py-0.5 font-mono text-xs font-semibold text-accent">
                          P{rule.priority}
                        </span>
                        <h3 className="text-base font-semibold text-ink">{rule.name}</h3>
                        <Badge tone={site ? 'accent' : 'muted'}>
                          {site ? `站点：${site.name}` : '全局规则'}
                        </Badge>
                        {!enabled && <Badge tone="warn">已停用</Badge>}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
                        <span>
                          国家：
                          <strong className="font-mono text-ink">
                            {rule.match_country || '*'}
                          </strong>
                        </span>
                        {rule.match_region && (
                          <span>
                            · 省份/地区：
                            <strong className="font-mono text-ink">
                              {rule.match_region}
                            </strong>
                          </span>
                        )}
                        {rule.match_asns && (
                          <span>
                            · ASN：
                            <strong className="font-mono text-ink">{rule.match_asns}</strong>
                          </span>
                        )}
                        <span>
                          · 策略：{ROUTING_STRATEGY_LABELS[rule.strategy] ?? rule.strategy}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => openEditModal(rule)}
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                        编辑
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-danger hover:bg-danger/10 hover:text-danger"
                        onClick={() => setDeleteTarget(rule)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>

                  {/* 优先与备选推流机链路 */}
                  <div className="space-y-2 rounded-xl border border-line bg-subtle/50 p-3 text-xs">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="w-16 shrink-0 text-ink-muted">优先池</span>
                      {primaryIds.length === 0 ? (
                        <span className="text-ink-muted">未指定</span>
                      ) : (
                        primaryIds.map((id, idx) => {
                          const n = nodeMap.get(id);
                          return (
                            <span key={id} className="inline-flex items-center gap-1.5">
                              {idx > 0 && <ArrowRight className="h-3 w-3 text-ink-muted" />}
                              <span className="rounded-lg border border-accent/25 bg-accent/10 px-2 py-0.5 font-medium text-ink">
                                {n ? `${n.name}${n.region_tag ? ` (${n.region_tag})` : ''}` : id}
                              </span>
                            </span>
                          );
                        })
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="w-16 shrink-0 text-ink-muted">备选池</span>
                      {fallbackIds.length === 0 ? (
                        <span className="text-ink-muted">自动降级全局在线池 / Workers 兜底</span>
                      ) : (
                        fallbackIds.map((id, idx) => {
                          const n = nodeMap.get(id);
                          return (
                            <span key={id} className="inline-flex items-center gap-1.5">
                              {idx > 0 && <ArrowRight className="h-3 w-3 text-ink-muted" />}
                              <span className="rounded-lg border border-line bg-elevated px-2 py-0.5 text-ink-secondary">
                                {n ? `${n.name}${n.region_tag ? ` (${n.region_tag})` : ''}` : id}
                              </span>
                            </span>
                          );
                        })
                      )}
                    </div>
                  </div>
                </Card>
              );
            })
          )}
        </div>

        {/* 右侧调度模拟测试器 */}
        <div className="xl:col-span-5">
          <Card className="sticky top-6 space-y-5">
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-accent/15 text-accent">
                <Compass className="h-4.5 w-4.5" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-ink">调度模拟测试器</h2>
                <p className="text-xs text-ink-muted">
                  输入访客地区与运营商 ASN，实时演练规则命中与节点健康过滤结果
                </p>
              </div>
            </div>

            <form onSubmit={(e) => void handleSimulate(e)} className="space-y-4">
              <Field label="目标源站（可选）">
                <Select value={simSiteId} onChange={(e) => setSimSiteId(e.target.value)}>
                  <option value="">全局模拟（不限定源站）</option>
                  {sites.map((site) => (
                    <option key={site.id} value={site.id}>
                      {site.name} ({site.host})
                    </option>
                  ))}
                </Select>
              </Field>

              <div className="grid grid-cols-2 gap-3">
                <Field label="国家码" required>
                  <Input
                    placeholder="CN"
                    value={simCountry}
                    onChange={(e) => setSimCountry(e.target.value.toUpperCase())}
                    className="font-mono uppercase"
                  />
                </Field>
                <Field label="省份/地区码（可选）">
                  <Input
                    placeholder="例如 GD / BJ"
                    value={simRegion}
                    onChange={(e) => setSimRegion(e.target.value.toUpperCase())}
                    className="font-mono uppercase"
                  />
                </Field>
              </div>

              <div className="space-y-2">
                <Field label="运营商 ASN（可选）">
                  <Input
                    placeholder="例如 4134"
                    value={simAsn}
                    onChange={(e) => setSimAsn(e.target.value.replace(/\D/g, ''))}
                    className="font-mono"
                  />
                </Field>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setSimCountry('CN');
                      setSimAsn('4134');
                    }}
                    className="cursor-pointer rounded-lg border border-line bg-subtle px-2 py-1 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
                  >
                    电信 4134
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSimCountry('CN');
                      setSimAsn('4837');
                    }}
                    className="cursor-pointer rounded-lg border border-line bg-subtle px-2 py-1 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
                  >
                    联通 4837
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSimCountry('CN');
                      setSimAsn('9808');
                    }}
                    className="cursor-pointer rounded-lg border border-line bg-subtle px-2 py-1 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
                  >
                    移动 9808
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSimCountry('JP');
                      setSimAsn('');
                    }}
                    className="cursor-pointer rounded-lg border border-line bg-subtle px-2 py-1 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
                  >
                    日本访客
                  </button>
                </div>
              </div>

              <Button type="submit" variant="primary" loading={simulating} className="w-full">
                <Play className="h-4 w-4" />
                执行调度模拟
              </Button>
            </form>

            {simResult && (
              <div className="space-y-3.5 border-t border-line pt-4">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-ink-muted">命中规则</span>
                  <span className="font-medium text-ink">
                    {simResult.matched_rule ? simResult.matched_rule.name : '未命中专属规则'}
                  </span>
                </div>

                {/* 最终落点展示 */}
                <div
                  className={`rounded-2xl border p-3.5 ${
                    simResult.decision === 'node'
                      ? 'border-ok/30 bg-ok/10'
                      : simResult.decision === 'worker_fallback'
                        ? 'border-accent/30 bg-accent/10'
                        : 'border-danger/30 bg-danger/10'
                  }`}
                >
                  <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                    {simResult.decision === 'node' && (
                      <>
                        <Server className="h-4 w-4 text-ok" />
                        <span>
                          落点：{simResult.selected_node?.name}
                          {simResult.selected_node?.region_tag
                            ? ` (${simResult.selected_node.region_tag})`
                            : ''}
                        </span>
                      </>
                    )}
                    {simResult.decision === 'worker_fallback' && (
                      <>
                        <Cloud className="h-4 w-4 text-accent" />
                        <span>落点：CF Workers 边缘兜底推流</span>
                      </>
                    )}
                    {simResult.decision === 'rejected' && (
                      <>
                        <XCircle className="h-4 w-4 text-danger" />
                        <span>落点：拒绝播放 (503)</span>
                      </>
                    )}
                  </div>
                  {simResult.selected_node?.endpoint_url && (
                    <p className="mt-1 truncate font-mono text-xs text-ink-secondary">
                      {simResult.selected_node.endpoint_url}
                    </p>
                  )}
                  <p className="mt-1.5 text-xs text-ink-secondary">{simResult.reason}</p>
                </div>

                {/* 候选节点过滤明细 */}
                {simResult.candidates?.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-xs font-medium text-ink-secondary">
                      候选节点检查路径
                    </div>
                    <div className="space-y-1.5">
                      {simResult.candidates.map((cand) => (
                        <div
                          key={`${cand.pool}-${cand.node_id}`}
                          className="flex items-center justify-between gap-2 rounded-xl border border-line bg-subtle/60 px-3 py-2 text-xs"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            {cand.eligible ? (
                              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-ok" />
                            ) : (
                              <XCircle className="h-3.5 w-3.5 shrink-0 text-danger" />
                            )}
                            <span className="truncate font-medium text-ink">{cand.name}</span>
                            <span className="rounded bg-subtle px-1.5 py-0.5 text-[10px] text-ink-muted">
                              {cand.pool}
                            </span>
                          </div>
                          <span
                            className={`shrink-0 text-[11px] ${
                              cand.eligible ? 'text-ok' : 'text-ink-muted'
                            }`}
                          >
                            {cand.reason}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </Card>
        </div>
      </div>

      {/* 新增/编辑调度规则弹窗 */}
      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingRule ? `编辑调度规则 · ${editingRule.name}` : '新增地区预设调度规则'}
        subtitle="按国家、省份与运营商 ASN 精确分发至指定推流机池"
        footer={
          <>
            <Button variant="secondary" onClick={() => setModalOpen(false)} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" loading={saving} onClick={(e) => void handleSave(e)}>
              {editingRule ? '保存规则' : '创建规则'}
            </Button>
          </>
        }
      >
        <form onSubmit={(e) => void handleSave(e)} className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="规则名称" required>
              <Input
                placeholder="例如：中国电信 CN2 优先香港"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </Field>
            <Field label="作用范围">
              <Select
                value={draft.site_id}
                onChange={(e) => setDraft({ ...draft, site_id: e.target.value })}
              >
                <option value="">全局默认规则</option>
                {sites.map((s) => (
                  <option key={s.id} value={s.id}>
                    仅站点：{s.name} ({s.host})
                  </option>
                ))}
              </Select>
            </Field>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="优先级" hint="数字越小越优先匹配">
              <Input
                type="number"
                min={1}
                max={9999}
                value={draft.priority}
                onChange={(e) => setDraft({ ...draft, priority: Number(e.target.value) || 100 })}
              />
            </Field>
            <Field label="池内选择策略">
              <Select
                value={draft.strategy}
                onChange={(e) =>
                  setDraft({ ...draft, strategy: e.target.value as RoutingStrategy })
                }
              >
                <option value="priority">主备顺位（按排列顺序优先）</option>
                <option value="weighted">加权轮询</option>
                <option value="remaining_quota">剩余流量比例优先</option>
                <option value="lowest_rtt">最低心跳延迟优先</option>
              </Select>
            </Field>
          </div>

          {/* 国家与省份匹配 */}
          <div className="space-y-3 rounded-2xl border border-line bg-subtle/40 p-4">
            <div className="flex items-center gap-2 text-xs font-medium text-ink">
              <Route className="h-3.5 w-3.5 text-accent" />
              <span>访客来源匹配条件</span>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="国家/地区代码" hint="多个用逗号分隔，留空或 * 匹配全球">
                <Input
                  placeholder="CN"
                  value={draft.match_country}
                  onChange={(e) =>
                    setDraft({ ...draft, match_country: e.target.value.toUpperCase() })
                  }
                  className="font-mono uppercase"
                />
              </Field>
              <Field label="省份/地区码（可选）" hint="如 GD, ZJ, SH（留空不限）">
                <Input
                  placeholder="GD, SH"
                  value={draft.match_region}
                  onChange={(e) =>
                    setDraft({ ...draft, match_region: e.target.value.toUpperCase() })
                  }
                  className="font-mono uppercase"
                />
              </Field>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {COUNTRY_PRESETS.map((preset) => (
                <button
                  key={preset.code}
                  type="button"
                  onClick={() => setDraft({ ...draft, match_country: preset.code })}
                  className={`cursor-pointer rounded-lg border px-2 py-1 text-[11px] transition-colors ${
                    draft.match_country === preset.code
                      ? 'border-accent bg-accent/15 text-accent'
                      : 'border-line bg-subtle text-ink-secondary hover:text-ink'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <Field
              label="运营商 ASN 列表（可选）"
              hint="逗号分隔 ASN 编号，点击下方中国三大运营商按钮可快速填入"
            >
              <Input
                placeholder="例如：4134,4809"
                value={draft.match_asns}
                onChange={(e) => setDraft({ ...draft, match_asns: e.target.value })}
                className="font-mono"
              />
            </Field>

            <div className="flex flex-wrap gap-2">
              {CN_CARRIER_ASN_PRESETS.map((carrier) => {
                const currentAsns = parseTextList(draft.match_asns);
                const active = carrier.asns.every((a) => currentAsns.includes(a));
                return (
                  <button
                    key={carrier.name}
                    type="button"
                    onClick={() => toggleCarrierAsns(carrier.asns)}
                    className={`cursor-pointer rounded-xl border px-3 py-1.5 text-xs transition-colors ${
                      active
                        ? 'border-accent bg-accent/15 font-medium text-accent'
                        : 'border-line bg-elevated/60 text-ink-secondary hover:border-accent/40 hover:text-ink'
                    }`}
                  >
                    {carrier.name} · <span className="font-mono">{carrier.asns.join(',')}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <OrderedNodePoolPicker
            label="优先推流机池"
            hint="规则命中后首先从此池按策略选取健康节点（可上下调整主备顺位）"
            nodes={nodes}
            selectedIds={draft.primary_node_ids}
            onChange={(next) => setDraft({ ...draft, primary_node_ids: next })}
          />

          <OrderedNodePoolPicker
            label="备选推流机池（可选）"
            hint="优先池全部离线或流量耗尽时自动降级到此池；仍无可用则回退全局池或 Workers 兜底"
            nodes={nodes}
            selectedIds={draft.fallback_node_ids}
            onChange={(next) => setDraft({ ...draft, fallback_node_ids: next })}
          />

          <Switch
            checked={draft.enabled}
            onChange={(v) => setDraft({ ...draft, enabled: v })}
            label="启用该调度规则"
          />
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="确认删除调度规则"
        description={`确定要删除规则“${deleteTarget?.name ?? ''}”吗？删除后对应地区访客将由下一优先级规则或全局在线池接管。`}
        confirmText="确认删除"
        loading={deleting}
        onConfirm={handleConfirmDelete}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
}
