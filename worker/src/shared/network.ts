import ipaddr from 'ipaddr.js';
import {parse} from 'tldts';
import {check} from './base';

export function siteHost(host: string) {
  const parts = parse(host, {allowPrivateDomains: true});
  return (
    /^[a-z0-9.-]+$/i.test(host) &&
    !!parts.domain &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(parts.subdomain || '')
  );
}
export function matchesIp(ip: string, network: string) {
  try {
    const addr = ipaddr.process(ip);
    if (!network.includes('/')) return addr.toString() === ipaddr.process(network).toString();
    const [prefix, bits] = ipaddr.parseCIDR(network);
    return addr.kind() === prefix.kind() && addr.match(prefix, bits);
  } catch {
    return false;
  }
}
export function subnet(ip: string, mode: 'strict' | 'subnet' | 'off') {
  if (mode === 'off') return '';
  check(ipaddr.isValid(ip), '客户端地址不可用', 403);
  const addr = ipaddr.process(ip);
  const v4 = addr.kind() === 'ipv4';
  const bits = mode === 'strict' ? (v4 ? 32 : 128) : v4 ? 24 : 48;
  // 此处四种掩码都是整字节长度。
  const bytes = addr.toByteArray().map((b, i) => (i < bits / 8 ? b : 0));
  return ipaddr.fromByteArray(bytes).toString() + '/' + bits;
}
export function publicUrl(input: string, base?: string) {
  let url: URL;
  try {
    url = new URL(input, base);
  } catch {
    throw new Error('地址格式错误');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  check(
    ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password,
    '上游 URL 不合法',
    403,
  );
  if (ipaddr.isValid(host)) {
    check(ipaddr.process(host).range() === 'unicast', '禁止访问保留地址', 403);
  } else {
    check(
      host.includes('.') &&
        !/(^|\.)(localhost|local|internal|lan|home|test|invalid|onion)$/i.test(host),
      '禁止访问内部域名',
      403,
    );
  }
  return url;
}
export function family(ua: string) {
  return (
    ua
      .toLowerCase()
      .match(
        /infuse|vidhub|jellyfin|emby|vlc|mpv|kodi|finamp|senplayer|explorer|chrome|safari|firefox/,
      )?.[0] || ''
  );
}
export function clientInfo(req: Request) {
  const fields = new Map<string, string>();
  for (const [k, v] of new URL(req.url).searchParams)
    fields.set(
      k
        .toLowerCase()
        .replace(/^x-emby-/, '')
        .replaceAll('-', ''),
      v,
    );
  for (const key of ['client', 'device', 'device-id', 'version', 'token']) {
    const value = req.headers.get('x-emby-' + key);
    if (value) fields.set(key.replaceAll('-', ''), value);
  }
  for (const header of ['authorization', 'x-emby-authorization']) {
    const auth = req.headers.get(header) || '';
    for (const m of auth.matchAll(/(\w+)\s*=\s*"([^"]*)"/g)) fields.set(m[1].toLowerCase(), m[2]);
  }
  const ua = req.headers.get('user-agent') || '';
  return {
    device_id: fields.get('deviceid') || '',
    device_name: fields.get('device') || '',
    version: fields.get('version') || '',
    client_name: fields.get('client') || family(ua) || 'unknown',
    user: fields.get('userid') || fields.get('token') || fields.get('api_key') || '',
    token: fields.get('token') || fields.get('api_key') || '',
    ua: family(ua),
  };
}
export function refererAllowed(headers: Headers, hosts: string[]) {
  if (!hosts.length) return true;
  return ['origin', 'referer'].every((k) => {
    const value = headers.get(k);
    if (value === null) return true;
    try {
      const url = new URL(value);
      return (
        ['https:', 'http:'].includes(url.protocol) &&
        hosts.some((raw) => {
          const host = raw.toLowerCase();
          return host.startsWith('*.')
            ? url.hostname.endsWith(host.slice(1))
            : url.hostname === host;
        })
      );
    } catch {
      return false;
    }
  });
}
