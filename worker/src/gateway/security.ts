import {check} from '../shared/base';
import type {Settings, Site} from '../shared/config';
import {matchesIp, refererAllowed} from '../shared/network';

export function access(req: Request, site: Site, settings: Settings) {
  const ip = req.headers.get('CF-Connecting-IP') || '',
    country = String(req.cf?.country ?? '').toUpperCase();
  const ua = (req.headers.get('User-Agent') || '').toLowerCase();
  const local = site.antihotlink;
  const refs = [site.host, ...settings.referer_whitelist, ...(local.referer_whitelist ?? [])];
  check(refererAllowed(req.headers, refs), '网页来源未授权', 403);
  for (const policy of [settings, local]) {
    check(!policy.ip_blacklist?.some((n) => matchesIp(ip, n)), '客户端地址已封锁', 403);
    check(
      !policy.ip_whitelist?.length || policy.ip_whitelist.some((n) => matchesIp(ip, n)),
      '客户端地址不在白名单',
      403,
    );
    check(!policy.blocked_countries?.some((c) => c.toUpperCase() === country), '地区已封锁', 403);
    check(
      !policy.blocked_user_agents?.some((s) => ua.includes(s.toLowerCase())),
      '客户端已封锁',
      403,
    );
  }
  check(
    !local.allowed_countries?.length ||
      local.allowed_countries.some((c) => c.toUpperCase() === country),
    '地区不在白名单',
    403,
  );
  return {ip, refs, mode: local.ip_binding ?? settings.default_ip_binding};
}
