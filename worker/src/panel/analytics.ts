import {check, now, rows, one, success} from '../shared/base';
import {settings, usage} from '../shared/config';

export async function analytics(req: Request, db: D1Database, path: string) {
  if (req.method !== 'GET' || !/^(dashboard|analytics)\//.test(path)) return null;
  const params = new URL(req.url).searchParams;
  const range = params.get('range') ?? (path.startsWith('analytics/') ? '7d' : '24h');
  const hours = ({'24h': 24, '7d': 168, '30d': 720} as Record<string, number>)[range];
  check(hours, '时间范围不正确');
  const t = now(),
    start = t - (t % 3600) - (hours - 1) * 3600;
  const site = params.get('site_id') || '',
    limit = Math.min(200, Math.max(1, Number(params.get('limit') || 50)));
  check(Number.isInteger(limit), '数量不正确');
  const filter = "(?='' OR site_id=?)";
  if (path === 'dashboard/overview') {
    // 站点和国家是同一批请求的不同切片，总量只累加节点及 Worker 两个来源。
    const [totals, counts, config, used] = await Promise.all([
      one(
        db,
        `SELECT total(CASE WHEN scope_type='node' THEN egress_bytes END) total_node_bytes,
        total(CASE WHEN scope_type='worker' THEN egress_bytes END) total_worker_bytes,total(requests) total_requests,
        total(img_hits) img_cache_hits,total(img_misses) img_cache_misses FROM traffic_hourly
        WHERE scope_type IN ('worker','node') AND bucket_hour>=?`,
        start,
      ),
      one(
        db,
        `SELECT count(*) total_nodes,count(*) FILTER(WHERE enabled AND status='online' AND last_heartbeat_at>=?) online_nodes,
        count(*) FILTER(WHERE status='exhausted') exhausted_nodes,(SELECT count(*) FROM sites) total_sites,
        (SELECT count(*) FROM devices WHERE last_seen_at>=?) active_devices,(SELECT count(*) FROM playback_sessions WHERE confirmed AND started_at>=?) real_plays FROM nodes`,
        t - 90,
        start,
        start,
      ),
      settings(db),
      usage(db),
    ]);
    const hits = Number(totals?.img_cache_hits),
      miss = Number(totals?.img_cache_misses);
    return success({
      range,
      ...totals,
      ...counts,
      img_hit_rate: hits / (hits + miss || 1),
      worker_daily_requests: used.daily,
      worker_daily_req_limit: config.worker_daily_req_limit,
      worker_monthly_bytes: used.monthly,
      worker_monthly_bytes_limit: config.worker_monthly_bytes_limit,
    });
  }
  if (path === 'dashboard/traffic') {
    const [series, by_node, by_site] = await Promise.all([
      rows(
        db,
        `SELECT strftime('%Y-%m-%dT%H:00:00Z',bucket_hour,'unixepoch') bucket,
        total(CASE WHEN scope_type='node' THEN egress_bytes END) node_bytes,total(CASE WHEN scope_type='worker' THEN egress_bytes END) worker_bytes,
        sum(requests) requests,sum(img_hits) img_hits,sum(img_misses) img_misses,sum(stream_dispatches) stream_dispatches,sum(worker_fallbacks) worker_fallbacks
        FROM traffic_hourly WHERE bucket_hour>=? AND scope_type IN ('worker','node') GROUP BY bucket_hour ORDER BY bucket_hour`,
        start,
      ),
      rows(
        db,
        'SELECT id node_id,name,region_tag,used_bytes_cycle,monthly_quota_bytes,used_bytes_today,daily_quota_bytes,day_start,status,active_conns,last_rtt_ms,warn_pct,cutoff_pct FROM nodes',
      ),
      rows(
        db,
        `SELECT s.id site_id,s.name,s.host,total(h.egress_bytes) egress_bytes,total(h.requests) requests,
        (SELECT count(*) FROM playback_sessions WHERE confirmed AND site_id=s.id AND started_at>=?) plays
        FROM sites s LEFT JOIN traffic_hourly h ON h.scope_type='site' AND h.scope_id=s.id AND h.bucket_hour>=? GROUP BY s.id`,
        start,
        start,
      ),
    ]);
    return success({series, by_node, by_site});
  }
  if (path === 'dashboard/heatmap') {
    const days = Array.from({length: 7}, (_, i) =>
      new Date((t - (6 - i) * 86400) * 1000).toISOString().slice(0, 10),
    );
    return success({
      days,
      cells: await rows(
        db,
        'SELECT day_date day,hour_of_day hour,sum(plays) plays FROM playback_heatmap WHERE day_date>=? GROUP BY day,hour ORDER BY day,hour',
        days[0],
      ),
    });
  }
  if (path === 'analytics/playbacks') {
    const [sessions, top_items] = await Promise.all([
      rows(
        db,
        'SELECT *,total_bytes bytes_sent FROM playback_sessions WHERE confirmed AND ' +
          filter +
          ' ORDER BY started_at DESC LIMIT ?',
        site,
        site,
        limit,
      ),
      rows(
        db,
        'SELECT item_id,max(item_name) item_name,site_id,count(*) plays,sum(total_bytes) total_bytes FROM playback_sessions WHERE confirmed AND ' +
          filter +
          ' GROUP BY site_id,item_id ORDER BY plays DESC LIMIT ?',
        site,
        site,
        limit,
      ),
    ]);
    return success({sessions, top_items});
  }
  if (path === 'analytics/devices') {
    const [clients, devices] = await Promise.all([
      rows(
        db,
        'SELECT client_name,count(*) count,sum(plays) plays FROM devices WHERE ' +
          filter +
          ' GROUP BY client_name ORDER BY count DESC',
        site,
        site,
      ),
      rows(
        db,
        'SELECT *,ip_subnet masked_ip,version client_version FROM devices WHERE ' +
          filter +
          ' ORDER BY last_seen_at DESC LIMIT ?',
        site,
        site,
        limit,
      ),
    ]);
    return success({clients, devices});
  }
  if (path === 'analytics/geo')
    return success({
      countries: await rows(
        db,
        `WITH geo AS
    (SELECT scope_id country,sum(requests) requests,sum(egress_bytes) egress_bytes,0 plays FROM traffic_hourly WHERE bucket_hour>=? AND scope_type='country' GROUP BY scope_id
     UNION ALL SELECT country,0,0,count(*) FROM playback_sessions WHERE confirmed AND started_at>=? GROUP BY country)
    SELECT country,sum(requests) requests,sum(egress_bytes) egress_bytes,sum(plays) plays FROM geo GROUP BY country ORDER BY requests DESC`,
        start,
        start,
      ),
    });
  if (path === 'analytics/security-events')
    return success({
      events: await rows(
        db,
        'SELECT *,type event_type,ip client_ip FROM security_events ORDER BY created_at DESC,id DESC LIMIT ?',
        limit,
      ),
    });
  return null;
}
