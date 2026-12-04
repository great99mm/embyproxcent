import {
  Activity,
  Cloud,
  HardDrive,
  Image as ImageIcon,
  PlayCircle,
  RefreshCw,
  Server,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api } from '../api/client';
import { PlaybackHeatmap } from '../components/PlaybackHeatmap';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  LoadingState,
  PageHeader,
  QuotaBar,
} from '../components/ui';
import type {
  DashboardHeatmapResponse,
  DashboardOverview,
  DashboardTrafficResponse,
  TimeRange,
} from '../types/api';
import {
  formatBucketLabel,
  formatBytes,
  formatNumber,
  formatPercent,
  NODE_STATUS_META,
} from '../utils/format';

const RANGE_OPTIONS: { value: TimeRange; label: string }[] = [
  { value: '24h', label: '近 24 小时' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
];

type ChartMode = 'bytes' | 'requests';

/**
 * 总览大屏页：展示双端核心指标、反代机 vs Workers 流量/请求趋势、7×24 播放热力图与推流机实时状态。
 */
export function DashboardPage() {
  const [range, setRange] = useState<TimeRange>('24h');
  const [chartMode, setChartMode] = useState<ChartMode>('bytes');
  const [overview, setOverview] = useState<DashboardOverview | null>(null);
  const [traffic, setTraffic] = useState<DashboardTrafficResponse | null>(null);
  const [heatmap, setHeatmap] = useState<DashboardHeatmapResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(
    async (silent = false) => {
      if (silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const [ov, tr, hm] = await Promise.all([
          api.dashboard.overview(range),
          api.dashboard.traffic(range),
          api.dashboard.heatmap(),
        ]);
        setOverview(ov);
        setTraffic(tr);
        setHeatmap(hm);
      } catch (err) {
        setError(err instanceof Error ? err.message : '加载总览数据失败');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [range]
  );

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  const chartData = useMemo(() => {
    if (!traffic?.series) return [];
    return traffic.series.map((point) => ({
      ...point,
      label: formatBucketLabel(point.bucket, range),
    }));
  }, [traffic, range]);

  const workerReqPct =
    overview && overview.worker_daily_req_limit > 0
      ? Math.min((overview.worker_daily_requests / overview.worker_daily_req_limit) * 100, 100)
      : 0;

  return (
    <div>
      <PageHeader
        title="系统总览"
        description="实时监控反代推流集群、Cloudflare Workers 边缘额度与观影活跃趋势"
        actions={
          <>
            <div className="glass-panel inline-flex rounded-xl p-1">
              {RANGE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setRange(opt.value)}
                  className={`cursor-pointer rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                    range === opt.value
                      ? 'bg-accent text-white shadow-xs'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <Button
              variant="secondary"
              size="sm"
              loading={refreshing}
              onClick={() => void loadData(true)}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              刷新
            </Button>
          </>
        }
      />

      {error && <ErrorBanner message={error} onRetry={() => void loadData(false)} />}

      {loading && !overview ? (
        <LoadingState label="正在加载总览指标与趋势数据…" />
      ) : (
        <div className="space-y-6">
          {/* 核心指标卡片 */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <Card>
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-ink-secondary">反代机累计流量</span>
                <HardDrive className="h-4 w-4 text-accent" />
              </div>
              <div className="mt-3 text-2xl font-semibold tabular-nums tracking-tight text-ink">
                {formatBytes(overview?.total_node_bytes)}
              </div>
              <p className="mt-1.5 text-xs text-ink-muted">
                周期内由 Rust 推流集群实际发出的视频流总字节
              </p>
            </Card>

            <Card>
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-ink-secondary">
                  CF Workers 流量与今日配额
                </span>
                <Cloud className="h-4 w-4 text-accent-alt" />
              </div>
              <div className="mt-3 flex items-baseline justify-between gap-2">
                <span className="text-2xl font-semibold tabular-nums tracking-tight text-ink">
                  {formatBytes(overview?.total_worker_bytes)}
                </span>
                <span className="text-xs tabular-nums text-ink-secondary">
                  今日 {formatNumber(overview?.worker_daily_requests)} /{' '}
                  {formatNumber(overview?.worker_daily_req_limit)} 次
                </span>
              </div>
              <QuotaBar
                used={overview?.worker_daily_requests ?? 0}
                limit={overview?.worker_daily_req_limit ?? 100000}
                warnPct={75}
                cutoffPct={90}
                className="mt-2.5"
              />
              <div className="mt-1.5 flex items-center justify-between text-[11px] text-ink-muted">
                <span>日请求占用 {workerReqPct.toFixed(1)}%</span>
                <span className="tabular-nums">
                  月兜底 {formatBytes(overview?.worker_monthly_bytes)} /{' '}
                  {overview?.worker_monthly_bytes_limit
                    ? formatBytes(overview.worker_monthly_bytes_limit)
                    : '不限'}
                </span>
              </div>
            </Card>

            <Card>
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-ink-secondary">总访问次数</span>
                <Activity className="h-4 w-4 text-accent" />
              </div>
              <div className="mt-3 text-2xl font-semibold tabular-nums tracking-tight text-ink">
                {formatNumber(overview?.total_requests)}
              </div>
              <p className="mt-1.5 text-xs text-ink-muted">
                涵盖 {overview?.total_sites ?? 0} 个源站的控制面 API、海报与播放调度请求
              </p>
            </Card>

            <Card>
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-ink-secondary">真实播放次数</span>
                <PlayCircle className="h-4 w-4 text-ok" />
              </div>
              <div className="mt-3 text-2xl font-semibold tabular-nums tracking-tight text-ink">
                {formatNumber(overview?.real_plays)}
              </div>
              <p className="mt-1.5 text-xs text-ink-muted">
                当前活跃观影设备 {formatNumber(overview?.active_devices)} 台
              </p>
            </Card>

            <Card>
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-ink-secondary">图片边缘缓存命中率</span>
                <ImageIcon className="h-4 w-4 text-accent" />
              </div>
              <div className="mt-3 text-2xl font-semibold tabular-nums tracking-tight text-ink">
                {formatPercent(overview?.img_hit_rate)}
              </div>
              <p className="mt-1.5 text-xs tabular-nums text-ink-muted">
                命中 {formatNumber(overview?.img_cache_hits)} · 回源{' '}
                {formatNumber(overview?.img_cache_misses)}
              </p>
            </Card>

            <Card>
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-ink-secondary">反代推流机集群</span>
                <Server className="h-4 w-4 text-accent" />
              </div>
              <div className="mt-3 flex items-baseline gap-2">
                <span className="text-2xl font-semibold tabular-nums tracking-tight text-ink">
                  {overview?.online_nodes ?? 0} / {overview?.total_nodes ?? 0}
                </span>
                <span className="text-xs text-ink-secondary">在线</span>
              </div>
              <div className="mt-2 flex items-center gap-2">
                {(overview?.exhausted_nodes ?? 0) > 0 ? (
                  <Badge tone="danger" dot>
                    {overview?.exhausted_nodes} 台配额耗尽
                  </Badge>
                ) : (
                  <Badge tone="ok" dot>
                    全集群配额正常
                  </Badge>
                )}
              </div>
            </Card>
          </div>

          {/* 双端流量趋势图 */}
          <Card>
            <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-base font-semibold text-ink">双端趋势监控</h2>
                <p className="mt-0.5 text-xs text-ink-muted">
                  对比反代推流机集群与 Cloudflare Workers 边缘兜底的实时负载
                </p>
              </div>
              <div className="inline-flex rounded-xl border border-line bg-subtle p-1">
                <button
                  type="button"
                  onClick={() => setChartMode('bytes')}
                  className={`cursor-pointer rounded-lg px-3 py-1 text-xs font-medium transition-colors ${
                    chartMode === 'bytes'
                      ? 'bg-elevated text-ink shadow-xs'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  流量视角
                </button>
                <button
                  type="button"
                  onClick={() => setChartMode('requests')}
                  className={`cursor-pointer rounded-lg px-3 py-1 text-xs font-medium transition-colors ${
                    chartMode === 'requests'
                      ? 'bg-elevated text-ink shadow-xs'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  请求与调度视角
                </button>
              </div>
            </div>

            {chartData.length === 0 ? (
              <EmptyState
                title="当前时间范围内暂无流量曲线"
                description="当推流机上报心跳或网关产生访问流量后，这里会自动绘制双端趋势。"
              />
            ) : (
              <div className="h-[290px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                    <defs>
                      <linearGradient id="gradNode" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="var(--accent-primary)" stopOpacity={0.34} />
                        <stop offset="95%" stopColor="var(--accent-primary)" stopOpacity={0.0} />
                      </linearGradient>
                      <linearGradient id="gradWorker" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="var(--accent-secondary)" stopOpacity={0.3} />
                        <stop offset="95%" stopColor="var(--accent-secondary)" stopOpacity={0.0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--chart-grid)" vertical={false} />
                    <XAxis
                      dataKey="label"
                      stroke="var(--chart-axis)"
                      tick={{ fontSize: 11 }}
                      tickLine={false}
                      axisLine={false}
                      minTickGap={24}
                    />
                    <YAxis
                      stroke="var(--chart-axis)"
                      tick={{ fontSize: 11 }}
                      tickLine={false}
                      axisLine={false}
                      width={68}
                      tickFormatter={(v: number) =>
                        chartMode === 'bytes' ? formatBytes(v, 1) : formatNumber(v)
                      }
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: 'var(--chart-tooltip-bg)',
                        border: '1px solid var(--border-strong)',
                        borderRadius: '14px',
                        fontSize: '12px',
                        color: 'var(--text-primary)',
                      }}
                      formatter={(value: number, name: string) => [
                        chartMode === 'bytes' ? formatBytes(value) : formatNumber(value),
                        name,
                      ]}
                    />
                    {chartMode === 'bytes' ? (
                      <>
                        <Area
                          type="monotone"
                          dataKey="node_bytes"
                          name="反代推流机流量"
                          stroke="var(--accent-primary)"
                          strokeWidth={2}
                          fill="url(#gradNode)"
                        />
                        <Area
                          type="monotone"
                          dataKey="worker_bytes"
                          name="CF Workers 流量"
                          stroke="var(--accent-secondary)"
                          strokeWidth={2}
                          fill="url(#gradWorker)"
                        />
                      </>
                    ) : (
                      <>
                        <Area
                          type="monotone"
                          dataKey="requests"
                          name="总请求数"
                          stroke="var(--accent-primary)"
                          strokeWidth={2}
                          fill="url(#gradNode)"
                        />
                        <Area
                          type="monotone"
                          dataKey="stream_dispatches"
                          name="推流机调度次数"
                          stroke="var(--status-ok)"
                          strokeWidth={2}
                          fillOpacity={0}
                        />
                        <Area
                          type="monotone"
                          dataKey="worker_fallbacks"
                          name="Workers 兜底次数"
                          stroke="var(--accent-secondary)"
                          strokeWidth={2}
                          fill="url(#gradWorker)"
                        />
                      </>
                    )}
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            )}
          </Card>

          {/* 7×24 播放热力图 */}
          <Card>
            <div className="mb-4">
              <h2 className="text-base font-semibold text-ink">近 7 天 × 24 小时播放热力图</h2>
              <p className="mt-0.5 text-xs text-ink-muted">
                按小时聚合的真实观影频次分布，帮助识别晚高峰推流负载
              </p>
            </div>
            <PlaybackHeatmap data={heatmap} />
          </Card>

          {/* 反代机实时状态列表 */}
          <Card>
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-ink">反代推流机实时状态</h2>
                <p className="mt-0.5 text-xs text-ink-muted">
                  各节点当前配额水位、并发连接与心跳延迟概览
                </p>
              </div>
              <span className="text-xs tabular-nums text-ink-muted">
                共 {traffic?.by_node?.length ?? 0} 台节点
              </span>
            </div>

            {!traffic?.by_node?.length ? (
              <EmptyState
                title="尚未接入反代推流机"
                description="前往“推流机”页面新增节点并部署 emby-proxy 托管模式后，节点运行状态会实时呈现在此。"
              />
            ) : (
              <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3">
                {traffic.by_node.map((node) => {
                  const statusMeta = NODE_STATUS_META[node.status] ?? {
                    label: node.status,
                    tone: 'muted' as const,
                  };
                  const pct =
                    node.monthly_quota_bytes > 0
                      ? (node.used_bytes_cycle / node.monthly_quota_bytes) * 100
                      : 0;
                  const todayStartSec = Math.floor(Date.now() / 1000 / 86400) * 86400;
                  const usedToday =
                    (node.day_start ?? 0) >= todayStartSec ? Number(node.used_bytes_today ?? 0) : 0;
                  const dailyQuota = Number(node.daily_quota_bytes ?? 0);
                  const dailyPct = dailyQuota > 0 ? (usedToday / dailyQuota) * 100 : 0;

                  return (
                    <div
                      key={node.node_id}
                      className="rounded-2xl border border-line bg-subtle/60 p-4 transition-colors hover:bg-hover/70"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-semibold text-ink">
                              {node.name}
                            </span>
                            {node.region_tag && (
                              <span className="rounded-md bg-subtle px-1.5 py-0.5 font-mono text-[11px] text-ink-secondary">
                                {node.region_tag}
                              </span>
                            )}
                          </div>
                        </div>
                        <Badge tone={statusMeta.tone} dot>
                          {statusMeta.label}
                        </Badge>
                      </div>

                      <div className="mt-3.5 space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-ink-muted">本月配额</span>
                          <span className="tabular-nums text-ink-secondary">
                            {formatBytes(node.used_bytes_cycle)} /{' '}
                            {node.monthly_quota_bytes > 0
                              ? `${formatBytes(node.monthly_quota_bytes)} (${pct.toFixed(1)}%)`
                              : '不限'}
                          </span>
                        </div>
                        <QuotaBar
                          used={node.used_bytes_cycle}
                          limit={node.monthly_quota_bytes}
                          warnPct={node.warn_pct ?? 80}
                          cutoffPct={node.cutoff_pct ?? 98}
                        />
                        {dailyQuota > 0 && (
                          <div className="pt-1.5">
                            <div className="mb-1 flex items-center justify-between text-xs">
                              <span className="text-ink-muted">今日配额</span>
                              <span className="tabular-nums text-ink-secondary">
                                {formatBytes(usedToday)} / {formatBytes(dailyQuota)} (
                                {dailyPct.toFixed(1)}%)
                              </span>
                            </div>
                            <QuotaBar
                              used={usedToday}
                              limit={dailyQuota}
                              warnPct={node.warn_pct ?? 80}
                              cutoffPct={node.cutoff_pct ?? 98}
                            />
                          </div>
                        )}
                      </div>

                      <div className="mt-3.5 flex items-center justify-between border-t border-line pt-2.5 text-xs text-ink-secondary">
                        <span className="tabular-nums">并发连接：{node.active_conns}</span>
                        <span className="tabular-nums">
                          延迟：
                          {node.last_rtt_ms !== null && node.last_rtt_ms !== undefined
                            ? `${Math.round(node.last_rtt_ms)} ms`
                            : '暂无'}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}
