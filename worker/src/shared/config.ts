import {z} from 'zod';
import ipaddr from 'ipaddr.js';
import {now, rows, one, type Row} from './base';
import {publicUrl, siteHost} from './network';

export const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const label = z.string().trim().min(1).max(200);
const flag = z.union([z.boolean(), z.literal(0), z.literal(1)]).transform(Boolean);
const positive = z.number().int().positive().safe();
const count = z.number().int().nonnegative().safe();
const list = z.array(z.string().min(1).max(255)).max(256);
const networks = list.refine(
  (arr) =>
    arr.every((v) => {
      try {
        if (v.includes('/')) ipaddr.parseCIDR(v);
        else ipaddr.parse(v);
        return true;
      } catch {
        return false;
      }
    }),
  '网段格式错误',
);
const http = z
  .string()
  .trim()
  .max(4096)
  .refine((s) => {
    try {
      return !!publicUrl(s);
    } catch {
      return false;
    }
  }, '需要公网 HTTP(S) 地址（如 https://origin.example.com）');
// 单独校验公网 HTTPS 地址，避免链式 refine 对非法 URL 调用 new URL() 抛出未捕获异常。
const httpsUrl = z
  .string()
  .trim()
  .max(4096)
  .refine((s) => {
    try {
      return publicUrl(s).protocol === 'https:';
    } catch {
      return false;
    }
  }, '推流机需要公网 HTTPS 地址（如 https://node.example.com:2083）');
export const securitySchema = z.object({
  ip_binding: z.enum(['subnet', 'strict', 'off']),
  bind_ua: flag,
  referer_whitelist: list,
  ip_whitelist: networks,
  ip_blacklist: networks,
  allowed_countries: list,
  blocked_countries: list,
  blocked_user_agents: list,
});
export const siteSchema = z.object({
  name: label,
  host: z.string().trim().toLowerCase().refine(siteHost, '需要独立一级子域名'),
  upstream_url: http,
  insecure_tls: flag.default(false).refine((v) => !v, 'Workers 回源需要可信 TLS 证书'),
  enabled: flag.default(true),
  fallback_mode: z.enum(['worker', 'reject']).default('worker'),
  cache_enabled: flag.default(true),
  cache_ttl_sec: count.default(0),
  allowed_node_ids: z
    .array(identifier)
    .max(256)
    .nullish()
    .transform((v) => v ?? null),
  antihotlink: securitySchema.partial().default({}),
});
export const nodeSchema = z.object({
  name: label,
  endpoint_url: httpsUrl,
  region_tag: z.string().max(100).default(''),
  enabled: flag.default(true),
  monthly_quota_bytes: count.default(0),
  daily_quota_bytes: count.default(0),
  quota_reset_day: positive.max(31).default(1),
  billing_mode: z.enum(['egress', 'ingress', 'both', 'bidirectional', 'max']).default('egress'),
  weight: positive.max(10000).default(1),
  warn_pct: count.max(100).default(80),
  cutoff_pct: positive.max(100).default(95),
});
export const ruleSchema = z.object({
  name: label,
  site_id: identifier.nullish().transform((v) => v ?? null),
  priority: count.default(100),
  match_country: z.string().trim().toUpperCase().default(''),
  match_region: z.string().trim().toUpperCase().default(''),
  match_continent: z.string().trim().toUpperCase().default(''),
  match_asns: z
    .preprocess(
      (v) =>
        typeof v === 'string'
          ? v
              .split(/[\s,，]+/)
              .filter(Boolean)
              .map(Number)
          : v,
      z.array(positive).max(256),
    )
    .default([]),
  primary_node_ids: z.array(identifier).max(256).default([]),
  fallback_node_ids: z.array(identifier).max(256).default([]),
  strategy: z.enum(['priority', 'weighted', 'remaining_quota', 'lowest_rtt']).default('priority'),
  enabled: flag.default(true),
});
const repoSlug = z
  .string()
  .trim()
  .regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, '仓库格式应为 owner/repo');
export const settingsSchema = z.object({
  worker_daily_req_limit: count.default(80000),
  worker_monthly_bytes_limit: count.default(0),
  default_ip_binding: securitySchema.shape.ip_binding.default('subnet'),
  referer_whitelist: list.default([]),
  ip_whitelist: networks.default([]),
  ip_blacklist: networks.default([]),
  blocked_countries: list.default([]),
  blocked_user_agents: list.default(['aria2', 'wget', 'curl', 'IDM']),
  // 默认 1 天（86400 秒），仅写入 Cloudflare 边缘缓存，不占用自建推流机磁盘
  default_cache_ttl_sec: count.default(86400),
  cf_graphql_enabled: flag.default(true),
  cf_zone_id: z.string().default(''),
  token_ttl_sec: positive.max(86400).default(14400),
  cache_version: positive.default(1),
  config_cache_ttl_sec: positive.max(120).default(30),
  log_retention_days: positive.max(365).default(14),
  cf_api_token: z.string().max(1024).default(''),
  cf_account_id: z
    .string()
    .regex(/^([a-fA-F0-9]{32})?$/)
    .default(''),
  upstream_repo: repoSlug.default('great99mm/embyproxcent'),
  deploy_panel_repo: repoSlug.default(''),
  deploy_gateway_repo: repoSlug.default(''),
  github_sync_token: z.string().max(1024).default(''),
});
export type Settings = z.infer<typeof settingsSchema>;
export type Site = z.infer<typeof siteSchema> & {id: string; cache_version: number};
export type Node = z.infer<typeof nodeSchema> & {
  id: string;
  secret_enc: string;
  status: string;
  last_heartbeat_at: number;
  last_rtt_ms: number | null;
  used_bytes_cycle: number;
  used_bytes_today: number;
  day_start: number;
};
export type Rule = z.infer<typeof ruleSchema> & {id: string};
export type Table = 'sites' | 'nodes' | 'routing_rules';
const jsonKeys: Record<string, string> = {
  antihotlink: 'antihotlink_json',
  allowed_node_ids: 'allowed_node_ids_json',
  primary_node_ids: 'primary_node_ids_json',
  fallback_node_ids: 'fallback_node_ids_json',
  match_asns: 'match_asns',
};
// 写入列来自 Zod 白名单；表名固定于路由分支，值始终使用绑定参数。
export function encode(input: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(input).map(([k, v]) => [
      jsonKeys[k] || k,
      jsonKeys[k]
        ? v === null
          ? null
          : JSON.stringify(v)
        : typeof v === 'boolean'
          ? Number(v)
          : v,
    ]),
  );
}
export function decode(row: Row) {
  const item: Record<string, unknown> = {...row};
  for (const [api, key] of Object.entries(jsonKeys)) {
    if (!(key in row)) continue;
    delete item[key];
    item[api] = row[key] === null ? null : JSON.parse(String(row[key]));
  }
  for (const k of ['enabled', 'insecure_tls', 'cache_enabled', 'confirmed'])
    if (k in row) item[k] = Boolean(row[k]);
  return item;
}
export function publicItem(row: Row) {
  const item = decode(row);
  if (Array.isArray(item.match_asns)) item.match_asns = item.match_asns.join(',');
  delete item.secret_enc;
  delete item.prev_secret_enc;
  return item;
}
export async function settings(db: D1Database) {
  const all = await rows(db, 'SELECT * FROM settings');
  return settingsSchema.parse(
    Object.fromEntries(all.map((r) => [r.key, JSON.parse(String(r.value))])),
  );
}
export async function usage(db: D1Database, ts = now()) {
  const date = new Date(ts * 1000);
  const day = ts - (ts % 86400),
    month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000;
  return (await one<{daily: number; monthly: number}>(
    db,
    `SELECT coalesce(sum(CASE WHEN bucket_hour>=? THEN requests ELSE 0 END),0) daily,
    coalesce(sum(egress_bytes),0) monthly FROM traffic_hourly WHERE scope_type='worker' AND bucket_hour>=?`,
    day,
    month,
  ))!;
}
export async function snapshot(db: D1Database) {
  const [sites, nodes, rules, config, used] = await Promise.all([
    rows(db, 'SELECT * FROM sites'),
    rows(db, 'SELECT * FROM nodes'),
    rows(db, 'SELECT * FROM routing_rules ORDER BY priority,id'),
    settings(db),
    usage(db),
  ]);
  return {
    sites: sites.map(decode) as Site[],
    nodes: nodes.map(decode) as Node[],
    rules: rules.map(decode) as Rule[],
    config,
    used,
  };
}
export type Snapshot = Awaited<ReturnType<typeof snapshot>>;
export function quotaAvailable(s: Snapshot) {
  return (
    (!s.config.worker_daily_req_limit || s.used.daily < s.config.worker_daily_req_limit) &&
    (!s.config.worker_monthly_bytes_limit || s.used.monthly < s.config.worker_monthly_bytes_limit)
  );
}
