import type {
  AnalyticsDevicesResponse,
  AnalyticsGeoResponse,
  AnalyticsPlaybacksResponse,
  AnalyticsSecurityEventsResponse,
  ApiEnvelope,
  ApiKeyItem,
  AuthMeResponse,
  BackupExportPayload,
  BackupImportResponse,
  CreateApiKeyPayload,
  CreateApiKeyResponse,
  DashboardHeatmapResponse,
  DashboardOverview,
  DashboardTrafficResponse,
  GlobalSettings,
  LoginPayload,
  LoginResponse,
  NodeConfigResponse,
  NodeFormPayload,
  NodeItem,
  NodeProvisionResponse,
  RoutingRuleItem,
  RoutingRulePayload,
  SimulateRoutingPayload,
  SimulateRoutingResponse,
  SiteFormPayload,
  SiteItem,
  SiteTestResult,
  SystemUpdateStatusResponse,
  SystemUpgradeResponse,
  TimeRange,
  UpdatePasswordPayload,
} from '../types/api';

const API_BASE = '/panel/api/v1';

/** 面板 API 请求错误，附带 HTTP 状态码和业务错误码。 */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

type UnauthorizedHandler = () => void;
let unauthorizedHandler: UnauthorizedHandler | null = null;

/** 注册全局 401 未认证回调，用于自动跳转至登录页。 */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

interface RequestOptions extends RequestInit {
  /** 为 true 时忽略 401 自动登出跳转（例如登录探测接口）。 */
  skipAuthRedirect?: boolean;
}

/**
 * 底层同源请求封装：
 * - 自动携带同源 HttpOnly Cookie (`credentials: 'same-origin'`)；
 * - 解析 `{ ok, data, error }` 标准信封；
 * - 遇到 401 自动触发登录失效回调。
 */
async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { skipAuthRedirect = false, headers, ...rest } = options;

  const mergedHeaders = new Headers(headers);
  if (rest.body && !mergedHeaders.has('Content-Type')) {
    mergedHeaders.set('Content-Type', 'application/json');
  }
  mergedHeaders.set('Accept', 'application/json');

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      credentials: 'same-origin',
      headers: mergedHeaders,
      ...rest,
    });
  } catch {
    throw new ApiError('无法连接到管理后端，请检查网络或服务状态', 0, 'NETWORK_ERROR');
  }

  let payload: ApiEnvelope<T> | null = null;
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    try {
      payload = (await response.json()) as ApiEnvelope<T>;
    } catch {
      payload = null;
    }
  }

  if (response.status === 401) {
    if (!skipAuthRedirect && unauthorizedHandler) {
      unauthorizedHandler();
    }
    const msg =
      payload && !payload.ok && payload.error
        ? payload.error
        : '登录会话已失效，请重新登录';
    throw new ApiError(msg, 401, payload && !payload.ok ? payload.code : 'UNAUTHORIZED');
  }

  if (!response.ok) {
    const msg =
      payload && !payload.ok && payload.error
        ? payload.error
        : `请求失败 (HTTP ${response.status})`;
    throw new ApiError(msg, response.status, payload && !payload.ok ? payload.code : undefined);
  }

  if (payload && typeof payload === 'object' && 'ok' in payload) {
    if (!payload.ok) {
      throw new ApiError(payload.error || '操作失败', response.status, payload.code);
    }
    return payload.data;
  }

  throw new ApiError('后端返回了无法解析的响应格式', response.status, 'INVALID_RESPONSE');
}

function buildQuery(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      sp.set(key, String(value));
    }
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
}

/** 面板 REST API 客户端集合。 */
export const api = {
  auth: {
    me(): Promise<AuthMeResponse> {
      return request<AuthMeResponse>('/auth/me', { skipAuthRedirect: true });
    },
    login(payload: LoginPayload): Promise<LoginResponse> {
      return request<LoginResponse>('/auth/login', {
        method: 'POST',
        body: JSON.stringify(payload),
        skipAuthRedirect: true,
      });
    },
    logout(): Promise<{ logged_out: boolean }> {
      return request<{ logged_out: boolean }>('/auth/logout', { method: 'POST' });
    },
    updatePassword(payload: UpdatePasswordPayload): Promise<{ updated: boolean }> {
      return request<{ updated: boolean }>('/auth/password', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
    },
    listApiKeys(): Promise<{ items: ApiKeyItem[] }> {
      return request<{ items: ApiKeyItem[] }>('/auth/api-keys');
    },
    createApiKey(payload: CreateApiKeyPayload): Promise<CreateApiKeyResponse> {
      return request<CreateApiKeyResponse>('/auth/api-keys', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
    deleteApiKey(id: string): Promise<{ deleted: boolean }> {
      return request<{ deleted: boolean }>(`/auth/api-keys/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
    },
  },

  dashboard: {
    overview(range: TimeRange): Promise<DashboardOverview> {
      return request<DashboardOverview>(`/dashboard/overview${buildQuery({ range })}`);
    },
    traffic(range: TimeRange): Promise<DashboardTrafficResponse> {
      return request<DashboardTrafficResponse>(`/dashboard/traffic${buildQuery({ range })}`);
    },
    heatmap(): Promise<DashboardHeatmapResponse> {
      return request<DashboardHeatmapResponse>('/dashboard/heatmap');
    },
  },

  analytics: {
    playbacks(params?: { limit?: number; site_id?: string }): Promise<AnalyticsPlaybacksResponse> {
      return request<AnalyticsPlaybacksResponse>(
        `/analytics/playbacks${buildQuery({ limit: params?.limit ?? 50, site_id: params?.site_id })}`
      );
    },
    devices(siteId?: string): Promise<AnalyticsDevicesResponse> {
      return request<AnalyticsDevicesResponse>(
        `/analytics/devices${buildQuery({ site_id: siteId })}`
      );
    },
    geo(range: TimeRange = '7d'): Promise<AnalyticsGeoResponse> {
      return request<AnalyticsGeoResponse>(`/analytics/geo${buildQuery({ range })}`);
    },
    securityEvents(limit = 50): Promise<AnalyticsSecurityEventsResponse> {
      return request<AnalyticsSecurityEventsResponse>(
        `/analytics/security-events${buildQuery({ limit })}`
      );
    },
  },

  sites: {
    list(): Promise<{ items: SiteItem[] }> {
      return request<{ items: SiteItem[] }>('/sites');
    },
    create(payload: SiteFormPayload): Promise<{ item: SiteItem }> {
      return request<{ item: SiteItem }>('/sites', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
    update(id: string, payload: Partial<SiteFormPayload>): Promise<{ item: SiteItem }> {
      return request<{ item: SiteItem }>(`/sites/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
    },
    delete(id: string): Promise<{ deleted: boolean }> {
      return request<{ deleted: boolean }>(`/sites/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
    },
    purgeCache(id: string): Promise<{ cache_version: number }> {
      return request<{ cache_version: number }>(`/sites/${encodeURIComponent(id)}/purge-cache`, {
        method: 'POST',
      });
    },
    test(id: string): Promise<SiteTestResult> {
      return request<SiteTestResult>(`/sites/${encodeURIComponent(id)}/test`, {
        method: 'POST',
      });
    },
  },

  nodes: {
    list(): Promise<{ items: NodeItem[] }> {
      return request<{ items: NodeItem[] }>('/nodes');
    },
    create(payload: NodeFormPayload): Promise<NodeProvisionResponse> {
      return request<NodeProvisionResponse>('/nodes', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
    update(id: string, payload: Partial<NodeFormPayload>): Promise<{ item: NodeItem }> {
      return request<{ item: NodeItem }>(`/nodes/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
    },
    delete(id: string): Promise<{ deleted: boolean }> {
      return request<{ deleted: boolean }>(`/nodes/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
    },
    rotateSecret(id: string, graceHours = 24): Promise<NodeProvisionResponse> {
      return request<NodeProvisionResponse>(`/nodes/${encodeURIComponent(id)}/rotate-secret`, {
        method: 'POST',
        body: JSON.stringify({ grace_hours: graceHours }),
      });
    },
    resetQuota(id: string): Promise<{ item: NodeItem }> {
      return request<{ item: NodeItem }>(`/nodes/${encodeURIComponent(id)}/reset-quota`, {
        method: 'POST',
      });
    },
    revokeTokens(id: string): Promise<{ item: NodeItem }> {
      return request<{ item: NodeItem }>(`/nodes/${encodeURIComponent(id)}/revoke-tokens`, {
        method: 'POST',
      });
    },
    getConfig(id: string): Promise<NodeConfigResponse> {
      return request<NodeConfigResponse>(`/nodes/${encodeURIComponent(id)}/config`);
    },
  },

  routingRules: {
    list(): Promise<{ items: RoutingRuleItem[] }> {
      return request<{ items: RoutingRuleItem[] }>('/routing-rules');
    },
    create(payload: RoutingRulePayload): Promise<{ item: RoutingRuleItem }> {
      return request<{ item: RoutingRuleItem }>('/routing-rules', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
    update(id: string, payload: Partial<RoutingRulePayload>): Promise<{ item: RoutingRuleItem }> {
      return request<{ item: RoutingRuleItem }>(`/routing-rules/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
    },
    delete(id: string): Promise<{ deleted: boolean }> {
      return request<{ deleted: boolean }>(`/routing-rules/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
    },
    simulate(payload: SimulateRoutingPayload): Promise<SimulateRoutingResponse> {
      return request<SimulateRoutingResponse>('/routing-rules/simulate', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
  },

  settings: {
    get(): Promise<{ settings: GlobalSettings }> {
      return request<{ settings: GlobalSettings }>('/settings');
    },
    update(payload: Partial<GlobalSettings>): Promise<{ settings: GlobalSettings }> {
      return request<{ settings: GlobalSettings }>('/settings', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
    },
    exportBackup(): Promise<BackupExportPayload> {
      return request<BackupExportPayload>('/backup/export');
    },
    importBackup(payload: unknown): Promise<BackupImportResponse> {
      return request<BackupImportResponse>('/backup/import', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
  },

  system: {
    updateStatus(): Promise<SystemUpdateStatusResponse> {
      return request<SystemUpdateStatusResponse>('/system/update-status');
    },
    upgrade(targets?: ('panel' | 'gateway')[]): Promise<SystemUpgradeResponse> {
      return request<SystemUpgradeResponse>('/system/upgrade', {
        method: 'POST',
        body: JSON.stringify(targets ? { targets } : {}),
      });
    },
  },
};
