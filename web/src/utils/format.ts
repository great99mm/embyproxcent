import type {
  BillingMode,
  IpBindingMode,
  NodeStatus,
  RoutingRuleItem,
  RoutingStrategy,
  SiteAntiHotlink,
  SiteItem,
} from '../types/api';

export const BYTES_PER_GB = 1024 * 1024 * 1024;

/** 将字节数格式化为易读单位（B / KB / MB / GB / TB）。 */
export function formatBytes(bytes: number | undefined | null, decimals = 2): string {
  const value = Number(bytes ?? 0);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const idx = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  const scaled = value / Math.pow(1024, idx);
  const fixed = idx === 0 ? 0 : scaled >= 100 ? 1 : decimals;
  return `${scaled.toFixed(fixed)} ${units[idx]}`;
}

/** 将字节转换为 GiB 数值，便于表单展示与编辑。 */
export function bytesToGb(bytes: number | undefined | null): number {
  const value = Number(bytes ?? 0);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Number((value / BYTES_PER_GB).toFixed(2));
}

/** 将整数计数格式化为紧凑形式或千分位形式。 */
export function formatNumber(value: number | undefined | null): string {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num)) return '0';
  return new Intl.NumberFormat('zh-CN').format(Math.round(num));
}

/** 格式化百分比（自动兼容 0-1 小数与 0-100 百分数）。 */
export function formatPercent(value: number | undefined | null, decimals = 1): string {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num) || num <= 0) return '0%';
  const pct = num <= 1 && num > 0 ? num * 100 : num;
  return `${Math.min(pct, 100).toFixed(decimals)}%`;
}

/** 将后端返回的秒级时间戳、毫秒级时间戳或 ISO 字符串解析为 Date。 */
export function parseTimestamp(value: number | string | null | undefined): Date | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms);
  }
  const asNum = Number(value);
  if (Number.isFinite(asNum) && asNum > 0) {
    const ms = asNum < 1e12 ? asNum * 1000 : asNum;
    return new Date(ms);
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** 格式化为完整中文日期时间。 */
export function formatDateTime(value: number | string | null | undefined): string {
  const date = parseTimestamp(value);
  if (!date) return '暂无';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

/** 格式化为相对时间（刚刚、X 分钟前等）。 */
export function formatRelativeTime(value: number | string | null | undefined): string {
  const date = parseTimestamp(value);
  if (!date) return '从未';
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
  if (diffSec < 0) return '刚刚';
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  return formatDateTime(date.getTime());
}

/** 格式化秒级时长（如 1h 24m 或 12m 30s）。 */
export function formatDuration(seconds: number | undefined | null): string {
  const total = Math.max(0, Math.round(Number(seconds ?? 0)));
  if (total < 60) return `${total} 秒`;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
  }
  return secs > 0 ? `${minutes} 分 ${secs} 秒` : `${minutes} 分钟`;
}

/** 格式化图表时间轴标签。 */
export function formatBucketLabel(bucket: string, range: '24h' | '7d' | '30d'): string {
  const date = parseTimestamp(bucket);
  if (!date) return bucket;
  if (range === '24h') {
    return `${String(date.getHours()).padStart(2, '0')}:00`;
  }
  if (range === '7d') {
    return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, '0')}时`;
  }
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

/** 兼容 SQLite 0/1 与布尔值。 */
export function toBool(value: boolean | number | undefined | null): boolean {
  return value === true || value === 1;
}

/** 安全解析站点的防盗链配置（兼容对象与 JSON 字符串两种返回形态）。 */
export function parseSiteAntiHotlink(site: SiteItem): SiteAntiHotlink {
  if (site.antihotlink && typeof site.antihotlink === 'object') {
    return site.antihotlink;
  }
  if (site.antihotlink_json) {
    if (typeof site.antihotlink_json === 'object') {
      return site.antihotlink_json;
    }
    try {
      const parsed = JSON.parse(site.antihotlink_json) as SiteAntiHotlink;
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

/** 安全解析调度规则的节点池数组（兼容数组与 JSON 字符串）。 */
export function parseRuleNodeIds(
  rule: RoutingRuleItem,
  field: 'primary' | 'fallback'
): string[] {
  const arr = field === 'primary' ? rule.primary_node_ids : rule.fallback_node_ids;
  if (Array.isArray(arr)) return arr;
  const raw = field === 'primary' ? rule.primary_node_ids_json : rule.fallback_node_ids_json;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map(String);
      }
    } catch {
      return [];
    }
  }
  return [];
}

/** 将换行或逗号分隔文本解析为去重字符串列表。 */
export function parseTextList(input: string): string[] {
  const items = input
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set(items));
}

/** 复制文本到剪贴板，带降级方案。 */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 降级到 textarea 选中复制
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/* ===================== 中文枚举标签与预设常量 ===================== */

export const NODE_STATUS_META: Record<
  NodeStatus,
  { label: string; tone: 'ok' | 'muted' | 'danger' | 'warn' }
> = {
  online: { label: '在线', tone: 'ok' },
  offline: { label: '离线', tone: 'muted' },
  exhausted: { label: '流量耗尽', tone: 'danger' },
  disabled: { label: '已停用', tone: 'warn' },
};

export const BILLING_MODE_LABELS: Record<BillingMode, string> = {
  egress: '仅计出站',
  bidirectional: '双向计费',
  max: '出入站取大',
};

export const IP_BINDING_LABELS: Record<IpBindingMode, string> = {
  subnet: '同网段 (/24, /48)',
  strict: '严格单 IP (/32, /128)',
  off: '关闭 IP 绑定',
};

export const ROUTING_STRATEGY_LABELS: Record<RoutingStrategy, string> = {
  priority: '主备顺位',
  weighted: '加权轮询',
  remaining_quota: '剩余流量优先',
  lowest_rtt: '最低延迟优先',
};

/** 常用国家/地区快捷预设 */
export const COUNTRY_PRESETS = [
  { code: 'CN', label: '中国大陆 (CN)' },
  { code: 'HK', label: '中国香港 (HK)' },
  { code: 'TW', label: '中国台湾 (TW)' },
  { code: 'JP', label: '日本 (JP)' },
  { code: 'SG', label: '新加坡 (SG)' },
  { code: 'US', label: '美国 (US)' },
  { code: 'KR', label: '韩国 (KR)' },
  { code: '*', label: '全球任意 (*)' },
] as const;

/** 中国三大运营商 ASN 快捷预设 */
export const CN_CARRIER_ASN_PRESETS = [
  { name: '中国电信', asns: ['4134', '4809'], hint: 'AS4134 / CN2 AS4809' },
  { name: '中国联通', asns: ['4837', '9929'], hint: 'AS4837 / 9929' },
  { name: '中国移动', asns: ['9808', '58453'], hint: 'AS9808 / CMI AS58453' },
] as const;

export function getCountryLabel(code: string | null | undefined): string {
  if (!code) return '未知';
  const upper = code.toUpperCase();
  const map: Record<string, string> = {
    CN: '中国大陆',
    HK: '中国香港',
    TW: '中国台湾',
    MO: '中国澳门',
    JP: '日本',
    SG: '新加坡',
    US: '美国',
    KR: '韩国',
    GB: '英国',
    DE: '德国',
    CA: '加拿大',
    AU: '澳大利亚',
    NL: '荷兰',
    FR: '法国',
    '*': '全球',
  };
  return map[upper] ? `${map[upper]} (${upper})` : upper;
}
