/**
 * 面板 REST API 统一类型定义。
 * 严格遵循 protocol_contract.md 第 3 节与 architecture_design.md 第 5 节的字段约定。
 */

export type TimeRange = '24h' | '7d' | '30d';
export type UserRole = 'admin' | 'readonly';
export type IpBindingMode = 'subnet' | 'strict' | 'off';
export type FallbackMode = 'worker' | 'reject';
export type BillingMode = 'egress' | 'bidirectional' | 'max';
export type NodeStatus = 'online' | 'offline' | 'exhausted' | 'disabled';
export type RoutingStrategy =
  | 'priority'
  | 'weighted'
  | 'remaining_quota'
  | 'lowest_rtt';

/** 统一 API 响应信封 */
export interface ApiSuccessResponse<T> {
  ok: true;
  data: T;
}

export interface ApiErrorResponse {
  ok: false;
  error: string;
  code?: string;
}

export type ApiEnvelope<T> = ApiSuccessResponse<T> | ApiErrorResponse;

/* ===================== Auth ===================== */

export interface AuthMeResponse {
  authenticated: boolean;
  role?: UserRole;
  needs_setup: boolean;
  totp_enabled: boolean;
}

export interface LoginPayload {
  password: string;
  totp_code?: string;
}

export interface LoginResponse {
  role: UserRole;
  expires_at: number | string;
}

export interface UpdatePasswordPayload {
  current_password: string;
  new_password: string;
}

export interface ApiKeyItem {
  id: string;
  name: string;
  role: UserRole;
  enabled?: boolean | number;
  key_prefix?: string;
  last_used_at?: number | string | null;
  created_at?: number | string;
}

export interface CreateApiKeyPayload {
  name: string;
  role: UserRole;
}

export interface CreateApiKeyResponse {
  item: ApiKeyItem;
  raw_key: string;
}

/* ===================== Dashboard & Analytics ===================== */

export interface DashboardOverview {
  range: TimeRange;
  total_node_bytes: number;
  total_worker_bytes: number;
  total_requests: number;
  real_plays: number;
  img_cache_hits: number;
  img_cache_misses: number;
  img_hit_rate: number;
  online_nodes: number;
  total_nodes: number;
  exhausted_nodes: number;
  total_sites: number;
  active_devices: number;
  worker_daily_requests: number;
  worker_daily_req_limit: number;
  worker_monthly_bytes: number;
  worker_monthly_bytes_limit: number;
}

export interface TrafficSeriesPoint {
  bucket: string;
  node_bytes: number;
  worker_bytes: number;
  requests: number;
  img_hits: number;
  img_misses: number;
  stream_dispatches: number;
  worker_fallbacks: number;
}

export interface NodeTrafficSummary {
  node_id: string;
  name: string;
  region_tag: string;
  used_bytes_cycle: number;
  monthly_quota_bytes: number;
  used_bytes_today?: number;
  daily_quota_bytes?: number;
  day_start?: number;
  status: NodeStatus;
  active_conns: number;
  last_rtt_ms?: number | null;
  warn_pct?: number;
  cutoff_pct?: number;
}

export interface SiteTrafficSummary {
  site_id: string;
  name: string;
  host: string;
  egress_bytes: number;
  requests: number;
  plays: number;
}

export interface DashboardTrafficResponse {
  series: TrafficSeriesPoint[];
  by_node: NodeTrafficSummary[];
  by_site: SiteTrafficSummary[];
}

export interface HeatmapCell {
  day: string;
  hour: number;
  plays: number;
}

export interface DashboardHeatmapResponse {
  days: string[];
  cells: HeatmapCell[];
}

export interface PlaybackSession {
  id?: string;
  psid?: string;
  site_id: string;
  site_name?: string;
  item_id: string;
  item_name: string;
  node_id: string;
  node_name?: string;
  user_hash?: string;
  device_id?: string;
  client_name?: string;
  device_name?: string;
  play_method?: string;
  country?: string;
  region?: string;
  asn?: number | string | null;
  started_at: number | string;
  last_seen_at?: number | string;
  ended_at?: number | string | null;
  duration_sec?: number;
  bytes_sent?: number;
  bytes?: number;
  confirmed?: boolean | number;
}

export interface TopPlaybackItem {
  item_id: string;
  item_name: string;
  site_id: string;
  site_name?: string;
  plays: number;
  total_bytes: number;
}

export interface AnalyticsPlaybacksResponse {
  sessions: PlaybackSession[];
  top_items: TopPlaybackItem[];
}

export interface ClientDistributionItem {
  client_name: string;
  count: number;
  plays: number;
}

export interface DeviceItem {
  site_id: string;
  site_name?: string;
  device_id: string;
  client_name: string;
  device_name: string;
  client_version?: string;
  app_version?: string;
  masked_ip?: string;
  last_ip_masked?: string;
  country?: string;
  last_country?: string;
  play_count?: number;
  plays?: number;
  last_seen_at?: number | string;
  last_active_at?: number | string;
}

export interface AnalyticsDevicesResponse {
  clients: ClientDistributionItem[];
  devices: DeviceItem[];
}

export interface GeoDistributionItem {
  country: string;
  requests: number;
  egress_bytes: number;
  plays: number;
}

export interface AnalyticsGeoResponse {
  countries: GeoDistributionItem[];
}

export interface SecurityEvent {
  id?: string | number;
  event_type: string;
  severity?: 'info' | 'warn' | 'warning' | 'error' | 'critical' | string;
  site_id?: string | null;
  node_id?: string | null;
  client_ip?: string | null;
  ip_masked?: string | null;
  country?: string | null;
  reason?: string;
  detail?: string;
  message?: string;
  created_at: number | string;
}

export interface AnalyticsSecurityEventsResponse {
  events: SecurityEvent[];
}

/* ===================== Sites ===================== */

export interface SiteAntiHotlink {
  ip_binding?: IpBindingMode;
  referer_whitelist?: string[];
  allowed_countries?: string[];
  blocked_countries?: string[];
  ip_whitelist?: string[];
  ip_blacklist?: string[];
}

export interface SiteItem {
  id: string;
  name: string;
  host: string;
  upstream_url: string;
  insecure_tls: boolean | number;
  fallback_mode: FallbackMode;
  cache_enabled: boolean | number;
  cache_ttl_sec: number;
  cache_version: number;
  allowed_node_ids?: string[] | null;
  allowed_node_ids_json?: string | null;
  antihotlink?: SiteAntiHotlink;
  antihotlink_json?: string | SiteAntiHotlink;
  enabled: boolean | number;
  last_play_at?: number | string | null;
  created_at?: number | string;
  updated_at?: number | string;
}

export interface SiteFormPayload {
  name: string;
  host: string;
  upstream_url: string;
  insecure_tls: boolean;
  fallback_mode: FallbackMode;
  cache_enabled: boolean;
  cache_ttl_sec: number;
  allowed_node_ids: string[] | null;
  antihotlink: SiteAntiHotlink;
  enabled: boolean;
}

export interface SiteTestResult {
  reachable: boolean;
  status?: number;
  latency_ms: number;
  server_name?: string;
  error?: string;
}

/* ===================== Nodes ===================== */

export interface NodeItem {
  id: string;
  name: string;
  endpoint_url: string;
  region_tag: string;
  monthly_quota_bytes: number;
  used_bytes_cycle: number;
  daily_quota_bytes?: number;
  used_bytes_today?: number;
  day_start?: number;
  quota_reset_day: number;
  billing_mode: BillingMode;
  warn_pct: number;
  cutoff_pct: number;
  weight: number;
  status: NodeStatus;
  last_heartbeat_at?: number | string | null;
  last_rtt_ms?: number | null;
  active_conns: number;
  revoked_before?: number;
  secret_grace_until?: number | null;
  enabled: boolean | number;
  version?: string | null;
  created_at?: number | string;
  updated_at?: number | string;
}

export interface NodeFormPayload {
  name: string;
  endpoint_url: string;
  region_tag: string;
  monthly_quota_bytes: number;
  daily_quota_bytes: number;
  quota_reset_day: number;
  billing_mode: BillingMode;
  warn_pct: number;
  cutoff_pct: number;
  weight: number;
  enabled: boolean;
}

export interface NodeProvisionResponse {
  item: NodeItem;
  raw_secret: string;
  config_toml: string;
  install_cmd?: string;
}

export interface NodeConfigResponse {
  config_toml: string;
  install_cmd: string;
}

/* ===================== Routing Rules ===================== */

export interface RoutingRuleItem {
  id: string;
  site_id?: string | null;
  name: string;
  priority: number;
  match_country?: string | null;
  match_region?: string | null;
  match_asns?: string | null;
  primary_node_ids?: string[];
  primary_node_ids_json?: string;
  fallback_node_ids?: string[];
  fallback_node_ids_json?: string;
  strategy: RoutingStrategy;
  enabled: boolean | number;
  created_at?: number | string;
  updated_at?: number | string;
}

export interface RoutingRulePayload {
  site_id: string | null;
  name: string;
  priority: number;
  match_country: string;
  match_region: string;
  match_asns: string;
  primary_node_ids: string[];
  fallback_node_ids: string[];
  strategy: RoutingStrategy;
  enabled: boolean;
}

export interface SimulateRoutingPayload {
  site_id?: string | null;
  country: string;
  region?: string;
  asn?: number | string;
}

export interface SimulateCandidate {
  node_id: string;
  name: string;
  pool: string;
  eligible: boolean;
  reason: string;
}

export interface SimulateRoutingResponse {
  matched_rule: RoutingRuleItem | null;
  decision: 'node' | 'worker_fallback' | 'rejected';
  selected_node?: {
    id: string;
    name: string;
    endpoint_url: string;
    region_tag: string;
  } | null;
  reason: string;
  candidates: SimulateCandidate[];
}

/* ===================== Settings & Backup ===================== */

export interface GlobalSettings {
  default_ip_binding: IpBindingMode;
  referer_whitelist: string[];
  ip_whitelist: string[];
  ip_blacklist: string[];
  blocked_countries: string[];
  blocked_user_agents: string[];
  worker_daily_req_limit: number;
  worker_monthly_bytes_limit: number;
  default_cache_ttl_sec?: number;
  log_retention_days?: number;
  cf_graphql_enabled?: boolean;
  cf_account_id?: string;
  cf_zone_id?: string;
  cf_api_token?: string;
  cf_api_token_configured?: boolean;
  upstream_repo?: string;
  deploy_panel_repo?: string;
  deploy_gateway_repo?: string;
  github_sync_token?: string;
  github_sync_token_configured?: boolean;
}

export interface SystemWorkflowRun {
  status: string;
  conclusion: string | null;
  html_url: string;
  created_at: string;
  updated_at: string;
}

export interface SystemUpdateStatusResponse {
  current: {
    upstream_repo: string;
    upstream_sha: string;
    upstream_short_sha: string;
    upstream_message: string;
    upstream_date: string;
    synced_at: string;
  };
  latest: {
    sha: string;
    short_sha: string;
    message: string;
    committed_at: string;
    html_url: string;
  } | null;
  check_error: string | null;
  has_update: boolean;
  repos: {
    upstream_repo: string;
    panel_repo: string;
    gateway_repo: string;
    panel_auto_detected?: boolean;
    gateway_auto_detected?: boolean;
    panel_actions_url: string;
    gateway_actions_url: string;
    token_configured: boolean;
  };
  runs: {
    panel: SystemWorkflowRun | null;
    gateway: SystemWorkflowRun | null;
  };
}

export interface SystemUpgradeTargetResult {
  target: 'panel' | 'gateway';
  repo: string;
  dispatched: boolean;
  actions_url: string;
  error?: string;
}

export interface SystemUpgradeResponse {
  results: SystemUpgradeTargetResult[];
}

export interface BackupExportPayload {
  exported_at: string;
  version: string | number;
  sites: SiteItem[];
  nodes_meta: Record<string, unknown>[];
  routing_rules: RoutingRuleItem[];
  settings: GlobalSettings;
}

export interface BackupImportResponse {
  imported: {
    sites: number;
    routing_rules: number;
    settings: number | boolean;
  };
}
