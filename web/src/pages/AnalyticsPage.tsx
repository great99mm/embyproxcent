import {
  Film,
  Globe2,
  MonitorSmartphone,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api } from '../api/client';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  LoadingState,
  PageHeader,
  Select,
} from '../components/ui';
import type {
  AnalyticsDevicesResponse,
  AnalyticsGeoResponse,
  AnalyticsPlaybacksResponse,
  AnalyticsSecurityEventsResponse,
  SiteItem,
  TimeRange,
} from '../types/api';
import {
  formatBytes,
  formatDateTime,
  formatDuration,
  formatNumber,
  formatRelativeTime,
  getCountryLabel,
} from '../utils/format';

type AnalyticsTab = 'playbacks' | 'devices' | 'geo' | 'security';

const CHART_COLORS = [
  'var(--accent-primary)',
  'var(--accent-secondary)',
  'var(--status-ok)',
  'var(--status-warn)',
  '#ec4899',
  '#14b8a6',
];

const EVENT_TYPE_LABELS: Record<string, { label: string; tone: 'danger' | 'warn' | 'accent' | 'muted' }> = {
  hotlink_blocked: { label: '防盗链拦截', tone: 'warn' },
  antihotlink: { label: '防盗链拦截', tone: 'warn' },
  referer_blocked: { label: 'Referer 拦截', tone: 'warn' },
  ip_blocked: { label: 'IP 封锁', tone: 'danger' },
  country_blocked: { label: '地区封锁', tone: 'warn' },
  ua_blocked: { label: '下载器拦截', tone: 'warn' },
  quota_cutoff: { label: '配额熔断', tone: 'danger' },
  quota_exhausted: { label: '配额耗尽', tone: 'danger' },
  login_failed: { label: '异常登录', tone: 'danger' },
  login_locked: { label: '爆破锁定', tone: 'danger' },
  secret_rotated: { label: '密钥轮换', tone: 'accent' },
  quota_reset: { label: '配额重置', tone: 'accent' },
};

/**
 * 播放统计与设备分析页：整合真实播放流水、热门影片排行、设备客户端分布、访客地区统计与安全拦截事件流。
 */
export function AnalyticsPage() {
  const [tab, setTab] = useState<AnalyticsTab>('playbacks');
  const [siteId, setSiteId] = useState('');
  const [geoRange, setGeoRange] = useState<TimeRange>('7d');

  const [sites, setSites] = useState<SiteItem[]>([]);
  const [playbacks, setPlaybacks] = useState<AnalyticsPlaybacksResponse | null>(null);
  const [devices, setDevices] = useState<AnalyticsDevicesResponse | null>(null);
  const [geo, setGeo] = useState<AnalyticsGeoResponse | null>(null);
  const [security, setSecurity] = useState<AnalyticsSecurityEventsResponse | null>(null);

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
        const [sitesRes, pbRes, devRes, geoRes, secRes] = await Promise.all([
          api.sites.list(),
          api.analytics.playbacks({ limit: 50, site_id: siteId || undefined }),
          api.analytics.devices(siteId || undefined),
          api.analytics.geo(geoRange),
          api.analytics.securityEvents(50),
        ]);
        setSites(sitesRes.items ?? []);
        setPlaybacks(pbRes);
        setDevices(devRes);
        setGeo(geoRes);
        setSecurity(secRes);
      } catch (err) {
        setError(err instanceof Error ? err.message : '加载分析数据失败');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [siteId, geoRange]
  );

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  const siteMap = useMemo(() => new Map(sites.map((s) => [s.id, s.name])), [sites]);

  const maxTopPlays = useMemo(() => {
    const items = playbacks?.top_items ?? [];
    return items.reduce((max, item) => Math.max(max, item.plays), 0) || 1;
  }, [playbacks]);

  const totalGeoBytes = useMemo(() => {
    return (geo?.countries ?? []).reduce((sum, c) => sum + (c.egress_bytes || 0), 0) || 1;
  }, [geo]);

  const tabs: { id: AnalyticsTab; label: string; icon: typeof Film; count?: number }[] = [
    {
      id: 'playbacks',
      label: '播放与热门',
      icon: Film,
      count: playbacks?.sessions?.length,
    },
    {
      id: 'devices',
      label: '设备分析',
      icon: MonitorSmartphone,
      count: devices?.devices?.length,
    },
    {
      id: 'geo',
      label: '访客地区',
      icon: Globe2,
      count: geo?.countries?.length,
    },
    {
      id: 'security',
      label: '安全拦截',
      icon: ShieldAlert,
      count: security?.events?.length,
    },
  ];

  return (
    <div>
      <PageHeader
        title="播放统计与设备分析"
        description="追踪真实观影会话、客户端占比、地区流量分布与防盗链拦截动态"
        actions={
          <>
            <div className="w-44">
              <Select
                value={siteId}
                onChange={(e) => setSiteId(e.target.value)}
                className="h-9 text-xs"
              >
                <option value="">全部 Emby 源站</option>
                {sites.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </Select>
            </div>
            <div className="w-32">
              <Select
                value={geoRange}
                onChange={(e) => setGeoRange(e.target.value as TimeRange)}
                className="h-9 text-xs"
              >
                <option value="24h">近 24 小时</option>
                <option value="7d">近 7 天</option>
                <option value="30d">近 30 天</option>
              </Select>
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

      {/* 视图切换标签 */}
      <div className="mb-6 flex flex-wrap gap-2">
        {tabs.map(({ id, label, icon: Icon, count }) => (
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
            {count !== undefined && (
              <span className="rounded-md bg-subtle px-1.5 py-0.5 text-xs tabular-nums text-ink-muted">
                {count}
              </span>
            )}
          </button>
        ))}
      </div>

      {loading && !playbacks ? (
        <LoadingState label="正在加载播放与设备统计…" />
      ) : (
        <>
          {/* 播放记录与热门排行 */}
          {tab === 'playbacks' && (
            <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
              <Card className="xl:col-span-8">
                <div className="mb-4">
                  <h2 className="text-base font-semibold text-ink">真实播放记录</h2>
                  <p className="mt-0.5 text-xs text-ink-muted">
                    结合 Playback 心跳与推流机真实传输字节去重后的近期播放流水
                  </p>
                </div>

                {!playbacks?.sessions?.length ? (
                  <EmptyState
                    title="暂无播放记录"
                    description="当客户端通过网关发起观影并产生有效推流后，播放记录会实时出现在此处。"
                  />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[700px] border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-line text-ink-muted">
                          <th className="pb-2.5 pr-3 font-medium">影片</th>
                          <th className="pb-2.5 pr-3 font-medium">源站</th>
                          <th className="pb-2.5 pr-3 font-medium">推流路径</th>
                          <th className="pb-2.5 pr-3 font-medium">客户端 / 地区</th>
                          <th className="pb-2.5 pr-3 text-right font-medium">时长</th>
                          <th className="pb-2.5 pr-3 text-right font-medium">消耗流量</th>
                          <th className="pb-2.5 text-right font-medium">时间</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line/70">
                        {playbacks.sessions.map((s, idx) => {
                          const isWorker = s.node_id === '__worker__';
                          const bytes = s.bytes_sent ?? s.bytes ?? 0;
                          return (
                            <tr
                              key={s.id ?? s.psid ?? `${s.item_id}-${idx}`}
                              className="transition-colors hover:bg-hover/40"
                            >
                              <td className="max-w-[200px] py-3 pr-3">
                                <div className="truncate font-medium text-ink">
                                  {s.item_name || `影片 #${s.item_id}`}
                                </div>
                              </td>
                              <td className="py-3 pr-3 text-ink-secondary">
                                {s.site_name || siteMap.get(s.site_id) || s.site_id}
                              </td>
                              <td className="py-3 pr-3">
                                <Badge tone={isWorker ? 'accent' : 'ok'}>
                                  {isWorker ? 'Workers 兜底' : s.node_name || s.node_id}
                                </Badge>
                              </td>
                              <td className="py-3 pr-3 text-ink-secondary">
                                <div>{s.client_name || '未知客户端'}</div>
                                <div className="text-[11px] text-ink-muted">
                                  {getCountryLabel(s.country)}
                                  {s.region ? ` · ${s.region}` : ''}
                                </div>
                              </td>
                              <td className="py-3 pr-3 text-right tabular-nums text-ink-secondary">
                                {formatDuration(s.duration_sec)}
                              </td>
                              <td className="py-3 pr-3 text-right font-medium tabular-nums text-ink">
                                {formatBytes(bytes)}
                              </td>
                              <td className="py-3 text-right tabular-nums text-ink-muted">
                                {formatDateTime(s.started_at)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>

              <Card className="xl:col-span-4">
                <div className="mb-4">
                  <h2 className="text-base font-semibold text-ink">热门影片排行</h2>
                  <p className="mt-0.5 text-xs text-ink-muted">按有效播放次数排序</p>
                </div>

                {!playbacks?.top_items?.length ? (
                  <EmptyState title="暂无热门影片数据" />
                ) : (
                  <div className="space-y-3.5">
                    {playbacks.top_items.map((item, idx) => {
                      const ratio = Math.max((item.plays / maxTopPlays) * 100, 6);
                      return (
                        <div key={`${item.site_id}-${item.item_id}`} className="space-y-1.5">
                          <div className="flex items-start justify-between gap-2 text-xs">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="font-mono text-ink-muted">
                                {String(idx + 1).padStart(2, '0')}
                              </span>
                              <span className="truncate font-medium text-ink">
                                {item.item_name || `影片 #${item.item_id}`}
                              </span>
                            </div>
                            <span className="shrink-0 tabular-nums text-ink-secondary">
                              {formatNumber(item.plays)} 次 · {formatBytes(item.total_bytes)}
                            </span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-subtle">
                            <div
                              className="h-full rounded-full bg-accent"
                              style={{ width: `${ratio}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </Card>
            </div>
          )}

          {/* 设备分析 */}
          {tab === 'devices' && (
            <div className="space-y-6">
              <Card>
                <div className="mb-4">
                  <h2 className="text-base font-semibold text-ink">客户端分布</h2>
                  <p className="mt-0.5 text-xs text-ink-muted">
                    统计 Infuse、VidHub、Emby 官方客户端等不同播放器的播放频次
                  </p>
                </div>

                {!devices?.clients?.length ? (
                  <EmptyState title="暂无客户端分布数据" />
                ) : (
                  <div className="h-[240px] w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart
                        data={devices.clients}
                        layout="vertical"
                        margin={{ top: 4, right: 20, left: 8, bottom: 4 }}
                      >
                        <CartesianGrid
                          strokeDasharray="3 3"
                          stroke="var(--chart-grid)"
                          horizontal={false}
                        />
                        <XAxis
                          type="number"
                          stroke="var(--chart-axis)"
                          tick={{ fontSize: 11 }}
                          tickLine={false}
                          axisLine={false}
                        />
                        <YAxis
                          type="category"
                          dataKey="client_name"
                          stroke="var(--chart-axis)"
                          tick={{ fontSize: 12 }}
                          tickLine={false}
                          axisLine={false}
                          width={110}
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
                            formatNumber(value),
                            name === 'plays' ? '播放次数' : '设备数量',
                          ]}
                        />
                        <Bar dataKey="plays" name="播放次数" radius={[0, 8, 8, 0]} barSize={18}>
                          {devices.clients.map((entry, idx) => (
                            <Cell
                              key={entry.client_name}
                              fill={CHART_COLORS[idx % CHART_COLORS.length]}
                            />
                          ))}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </Card>

              <Card>
                <div className="mb-4">
                  <h2 className="text-base font-semibold text-ink">活跃设备清单</h2>
                  <p className="mt-0.5 text-xs text-ink-muted">
                    展示最近访问网关的终端型号、版本与脱敏来源地址
                  </p>
                </div>

                {!devices?.devices?.length ? (
                  <EmptyState title="暂无活跃设备记录" />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[680px] border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-line text-ink-muted">
                          <th className="pb-2.5 pr-3 font-medium">客户端</th>
                          <th className="pb-2.5 pr-3 font-medium">设备名称</th>
                          <th className="pb-2.5 pr-3 font-medium">版本</th>
                          <th className="pb-2.5 pr-3 font-medium">脱敏 IP</th>
                          <th className="pb-2.5 pr-3 font-medium">地区</th>
                          <th className="pb-2.5 pr-3 text-right font-medium">播放次数</th>
                          <th className="pb-2.5 text-right font-medium">最近活跃</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line/70">
                        {devices.devices.map((dev) => (
                          <tr
                            key={`${dev.site_id}-${dev.device_id}`}
                            className="transition-colors hover:bg-hover/40"
                          >
                            <td className="py-3 pr-3 font-medium text-ink">
                              {dev.client_name || '未知'}
                            </td>
                            <td className="py-3 pr-3 text-ink-secondary">
                              {dev.device_name || dev.device_id}
                            </td>
                            <td className="py-3 pr-3 font-mono text-ink-muted">
                              {dev.client_version || dev.app_version || '-'}
                            </td>
                            <td className="py-3 pr-3 font-mono text-ink-secondary">
                              {dev.masked_ip || dev.last_ip_masked || '-'}
                            </td>
                            <td className="py-3 pr-3 text-ink-secondary">
                              {getCountryLabel(dev.country || dev.last_country)}
                            </td>
                            <td className="py-3 pr-3 text-right font-medium tabular-nums text-ink">
                              {formatNumber(dev.play_count ?? dev.plays ?? 0)}
                            </td>
                            <td className="py-3 text-right text-ink-muted">
                              {formatRelativeTime(dev.last_seen_at ?? dev.last_active_at)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            </div>
          )}

          {/* 访客地区分布 */}
          {tab === 'geo' && (
            <Card>
              <div className="mb-4">
                <h2 className="text-base font-semibold text-ink">访客地区分布</h2>
                <p className="mt-0.5 text-xs text-ink-muted">
                  按 Cloudflare 边缘识别的国家/地区汇总请求数、播放量与出站流量
                </p>
              </div>

              {!geo?.countries?.length ? (
                <EmptyState title="当前周期暂无地区分布统计" />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[600px] border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-line text-ink-muted">
                        <th className="pb-2.5 pr-3 font-medium">国家 / 地区</th>
                        <th className="pb-2.5 pr-3 text-right font-medium">总访问次数</th>
                        <th className="pb-2.5 pr-3 text-right font-medium">播放次数</th>
                        <th className="pb-2.5 pr-3 text-right font-medium">出站流量</th>
                        <th className="w-44 pb-2.5 font-medium">流量占比</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line/70">
                      {geo.countries.map((item) => {
                        const pct = Math.min(((item.egress_bytes || 0) / totalGeoBytes) * 100, 100);
                        return (
                          <tr
                            key={item.country}
                            className="transition-colors hover:bg-hover/40"
                          >
                            <td className="py-3 pr-3 font-medium text-ink">
                              {getCountryLabel(item.country)}
                            </td>
                            <td className="py-3 pr-3 text-right tabular-nums text-ink-secondary">
                              {formatNumber(item.requests)}
                            </td>
                            <td className="py-3 pr-3 text-right tabular-nums text-ink-secondary">
                              {formatNumber(item.plays)}
                            </td>
                            <td className="py-3 pr-3 text-right font-medium tabular-nums text-ink">
                              {formatBytes(item.egress_bytes)}
                            </td>
                            <td className="py-3">
                              <div className="flex items-center gap-2">
                                <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-subtle">
                                  <div
                                    className="h-full rounded-full bg-accent"
                                    style={{ width: `${Math.max(pct, item.egress_bytes > 0 ? 3 : 0)}%` }}
                                  />
                                </div>
                                <span className="w-10 text-right tabular-nums text-ink-muted">
                                  {pct.toFixed(0)}%
                                </span>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          )}

          {/* 安全拦截事件流 */}
          {tab === 'security' && (
            <Card>
              <div className="mb-4">
                <h2 className="text-base font-semibold text-ink">安全拦截与运维事件流</h2>
                <p className="mt-0.5 text-xs text-ink-muted">
                  记录防盗链拒绝、节点配额熔断、异常登录锁定与关键运维操作（默认保留 14 天）
                </p>
              </div>

              {!security?.events?.length ? (
                <EmptyState
                  title="近期无安全拦截事件"
                  description="系统运行平稳，未检测到防盗链违规、配额熔断或登录爆破记录。"
                />
              ) : (
                <div className="space-y-2.5">
                  {security.events.map((ev, idx) => {
                    const meta = EVENT_TYPE_LABELS[ev.event_type] ?? {
                      label: ev.event_type,
                      tone: 'muted' as const,
                    };
                    const detail = ev.reason || ev.detail || ev.message || '无附加说明';
                    const ip = ev.ip_masked || ev.client_ip;

                    return (
                      <div
                        key={ev.id ?? `${ev.event_type}-${idx}`}
                        className="flex flex-col justify-between gap-2 rounded-2xl border border-line bg-subtle/50 px-4 py-3 text-xs sm:flex-row sm:items-center"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge tone={meta.tone}>{meta.label}</Badge>
                            {ev.site_id && (
                              <span className="text-ink-secondary">
                                源站：{siteMap.get(ev.site_id) || ev.site_id}
                              </span>
                            )}
                            {ev.node_id && (
                              <span className="font-mono text-ink-secondary">
                                节点：{ev.node_id}
                              </span>
                            )}
                            {ip && (
                              <span className="font-mono text-ink-muted">{ip}</span>
                            )}
                            {ev.country && (
                              <span className="text-ink-muted">
                                {getCountryLabel(ev.country)}
                              </span>
                            )}
                          </div>
                          <p className="text-ink">{detail}</p>
                        </div>
                        <span className="shrink-0 tabular-nums text-ink-muted">
                          {formatDateTime(ev.created_at)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>
          )}
        </>
      )}
    </div>
  );
}
