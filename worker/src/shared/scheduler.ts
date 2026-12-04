import {now} from './base';
import {quotaAvailable, type Node, type Snapshot} from './config';

export interface Location {
  site_id?: string;
  country?: string;
  region?: string;
  asn?: number;
  continent?: string;
}
function eligibility(node: Node) {
  if (!node.enabled) return '节点已禁用';
  const t = now();
  const todayStart = t - (t % 86400);
  const usedToday = node.day_start >= todayStart ? node.used_bytes_today : 0;
  const monthlyOut =
    node.monthly_quota_bytes > 0 &&
    node.used_bytes_cycle >= (node.monthly_quota_bytes * node.cutoff_pct) / 100;
  const dailyOut =
    node.daily_quota_bytes > 0 && usedToday >= (node.daily_quota_bytes * node.cutoff_pct) / 100;
  if (monthlyOut) return '月流量已耗尽';
  if (dailyOut) return '日流量已耗尽';
  if (node.status === 'exhausted' && (node.day_start >= todayStart || !node.daily_quota_bytes))
    return '流量已耗尽';
  if (
    (node.status !== 'online' && node.status !== 'exhausted') ||
    node.last_heartbeat_at < t - 90
  )
    return '节点离线';
  return '';
}
const remaining = (n: Node) => {
  const todayStart = now() - (now() % 86400);
  const usedToday = n.day_start >= todayStart ? n.used_bytes_today : 0;
  const monthly = n.monthly_quota_bytes ? 1 - n.used_bytes_cycle / n.monthly_quota_bytes : Infinity;
  const daily = n.daily_quota_bytes ? 1 - usedToday / n.daily_quota_bytes : Infinity;
  return Math.min(monthly, daily);
};
function choose(pool: Node[], strategy: string) {
  if (strategy === 'lowest_rtt')
    return pool.reduce((a, b) =>
      (b.last_rtt_ms ?? Infinity) < (a.last_rtt_ms ?? Infinity) ? b : a,
    );
  if (strategy === 'remaining_quota')
    return pool.reduce((a, b) => (remaining(b) > remaining(a) ? b : a));
  if (strategy === 'weighted') {
    let ticket = Math.random() * pool.reduce((sum, n) => sum + n.weight, 0);
    for (const n of pool) {
      ticket -= n.weight;
      if (ticket < 0) return n;
    }
  }
  return pool[0];
}
const sticky = new Map<string, {id: string; until: number}>();
// 支持留空、通配符 * 或逗号分隔列表（如 "HK,TW,MO"），与管理面板预设保持一致。
function matchesCode(pattern: string, value?: string) {
  const tokens = pattern
    .split(/[\s,，]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (!tokens.length || tokens.includes('*')) return true;
  return !!value && tokens.includes(value.trim().toUpperCase());
}
// 站点优先于全局，再按规则优先级匹配。每次都重新判定健康状态，粘性不会绕过熔断。
export function schedule(s: Snapshot, loc: Location, session?: string) {
  const match =
    s.rules
      .filter(
        (r) =>
          r.enabled &&
          (!r.site_id || r.site_id === loc.site_id) &&
          matchesCode(r.match_country, loc.country) &&
          matchesCode(r.match_region, loc.region) &&
          matchesCode(r.match_continent, loc.continent) &&
          (!r.match_asns.length || r.match_asns.includes(loc.asn ?? 0)),
      )
      .sort((a, b) => Number(!!b.site_id) - Number(!!a.site_id) || a.priority - b.priority)[0] ??
    null;
  const site = s.sites.find((v) => v.id === loc.site_id);
  const allowedSet =
    site && Array.isArray(site.allowed_node_ids) ? new Set(site.allowed_node_ids) : null;
  const byId = new Map(s.nodes.map((n) => [n.id, n]));
  const pools: [string, string[]][] = [
    ['primary', match?.primary_node_ids ?? []],
    ['fallback', match?.fallback_node_ids ?? []],
    ['global', s.nodes.map((n) => n.id)],
  ];
  const candidates: {
    node_id: string;
    name: string;
    pool: string;
    eligible: boolean;
    reason: string;
  }[] = [];
  const seen = new Set<string>();
  let selected: Node | undefined;
  for (const [pool, ids] of pools) {
    const eligible: Node[] = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const n = byId.get(id);
      const reason = !n
        ? '节点不存在'
        : allowedSet && !allowedSet.has(id)
          ? '未在该源站可用推流机范围内'
          : eligibility(n);
      candidates.push({
        node_id: id,
        name: n?.name ?? id,
        pool,
        eligible: !reason,
        reason: reason || '可用',
      });
      if (n && !reason) eligible.push(n);
    }
    if (selected || !eligible.length) continue;
    const previous = session ? sticky.get(session) : undefined;
    selected =
      eligible.find((n) => previous && previous.until > now() && n.id === previous.id) ??
      choose(eligible, match?.strategy ?? 'priority');
  }
  if (session && selected) {
    if (sticky.size >= 4096) sticky.delete(sticky.keys().next().value!);
    sticky.set(session, {id: selected.id, until: now() + 1800});
  }
  const fallback = site?.fallback_mode !== 'reject' && quotaAvailable(s);
  const selected_node = selected && {
    id: selected.id,
    name: selected.name,
    endpoint_url: selected.endpoint_url,
    region_tag: selected.region_tag,
  };
  return {
    matched_rule: match ? {...match, match_asns: match.match_asns.join(',')} : null,
    candidates,
    selected_node,
    decision: selected ? 'node' : fallback ? 'worker_fallback' : 'rejected',
    reason: selected
      ? '已选择健康节点'
      : fallback
        ? '无可用节点，使用 Worker 推流'
        : '无可用节点，Worker 配额耗尽或兜底已关闭',
  };
}
