import {check, now, type Env} from '../shared/base';
import {quotaAvailable, type Site, type Snapshot} from '../shared/config';
import {issue, unseal, unwrap, type DispatchClaimV2} from '../shared/crypto';
import {family, matchesIp, publicUrl, refererAllowed, subnet} from '../shared/network';
import {schedule} from '../shared/scheduler';
import {expandSlots, isManifest, manifest} from './manifest';
import {track} from './playback';
import type {Client, Metrics} from './stats';
import {byteCount, fetchMedia, rewritten, structured} from './upstream';
import type {access} from './security';

interface Dispatch {
  req: Request;
  env: Env;
  site: Site;
  s: Snapshot;
  client: Client;
  security: ReturnType<typeof access>;
  metrics: Metrics;
}
export async function dispatcher(d: Dispatch, item: string, psid: string) {
  const {req, env, site, s, client, security, metrics} = d;
  const choice = schedule(
    s,
    {
      site_id: site.id,
      country: String(req.cf?.country || ''),
      region: String(req.cf?.regionCode || ''),
      asn: Number(req.cf?.asn),
      continent: String(req.cf?.continent || ''),
    },
    JSON.stringify([site.id, client.device_id || security.ip, item]),
  );
  check(choice.decision !== 'rejected', choice.reason, 503, 'QUOTA_EXHAUSTED');
  const node = s.nodes.find((n) => n.id === choice.selected_node?.id);
  const nid = node?.id ?? '__worker__',
    t = now();
  const secret = node ? await unwrap(env.MASTER_KEY, nid, node.secret_enc) : env.MASTER_KEY;
  const session = await track(env.DB, site.id, req, client, {psid, item, node: nid});
  const origin = node ? new URL(node.endpoint_url).origin : new URL(req.url).origin;
  metrics.stream_dispatches = 1;
  if (!node) metrics.worker_fallbacks = 1;
  const bound = subnet(security.ip, security.mode);
  return async (target: URL, headers: Record<string, string> = {}, nested = false) => {
    publicUrl(target.href);
    if (
      target.origin === new URL(site.upstream_url).origin &&
      client.token &&
      ![...target.searchParams.keys()].some((k) => /^(api_key|x-emby-token)$/i.test(k))
    ) {
      target.searchParams.set('api_key', client.token);
    }
    const claim: DispatchClaimV2 = {
      v: 2,
      nid,
      sid: site.id,
      url: target.href,
      kind: nested || isManifest(target) ? 'Manifest' : 'Media',
      depth: 0,
      iat: t,
      exp: t + s.config.token_ttl_sec,
      ip: bound,
      ua: site.antihotlink.bind_ua ? client.ua : '',
      ...session,
      headers,
      slots: [],
      vars: {},
      ref_hosts: security.refs,
    };
    return origin + (node ? '/_ep/s/' : '/_ep/w/') + (await issue(secret, claim));
  };
}
export async function playbackInfo(r: Response, target: URL, d: Dispatch, item: string) {
  if (!r.ok || d.req.method === 'HEAD') return r;
  const obj = JSON.parse(await structured(r));
  const url = new URL(d.req.url);
  const route = await dispatcher(
    d,
    item,
    String(obj.PlaySessionId || url.searchParams.get('PlaySessionId') || ''),
  );
  let links = 0;
  async function visit(value: unknown, inherited: Record<string, string>, depth: number) {
    if (!value || typeof value !== 'object') return;
    check(depth <= 64, '媒体描述嵌套过深', 502);
    const rec = value as Record<string, unknown>,
      headers = {...inherited};
    if (rec.RequiredHttpHeaders && typeof rec.RequiredHttpHeaders === 'object') {
      for (const [k, v] of Object.entries(rec.RequiredHttpHeaders)) {
        if (
          ['accept', 'accept-language', 'referer', 'origin', 'user-agent'].includes(
            k.toLowerCase(),
          ) &&
          typeof v === 'string' &&
          v.length <= 2048 &&
          !/[\r\n]/.test(v)
        )
          headers[k.toLowerCase()] = v;
      }
    }
    for (const [k, v] of Object.entries(rec)) {
      if (k.toLowerCase() === 'requiredhttpheaders') continue;
      if (typeof v === 'object') {
        await visit(v, headers, depth + 1);
        continue;
      }
      if (typeof v !== 'string' || !v) continue;
      if (
        !/^(DirectStreamUrl|TranscodingUrl|DeliveryUrl)$/i.test(k) &&
        !(k.toLowerCase() === 'path' && /^(https?:)?\/\//i.test(v))
      )
        continue;
      check(++links <= 2048, '媒体链接数量超限', 502);
      rec[k] = await route(
        publicUrl(v, target.href),
        headers,
        /^transcodingurl$/i.test(k) && /^(hls|dash)$/i.test(String(rec.TranscodingSubProtocol)),
      );
    }
  }
  await visit(obj, {}, 0);
  return rewritten(r, JSON.stringify(obj), 'application/json; charset=utf-8');
}
export async function fallback(d: Dispatch, token: string, tail: string) {
  const {req, env, site, s, metrics} = d;
  check(req.method === 'GET' || req.method === 'HEAD', '推流只支持读取', 405);
  const claim = await unseal(env.MASTER_KEY, '__worker__', token);
  check(
    claim.sid === site.id && claim.exp > now() && claim.iat <= now() + 60,
    '推流令牌已失效',
    403,
  );
  check(!claim.ip || matchesIp(d.security.ip, claim.ip), '令牌绑定地址不匹配', 403);
  check(
    !claim.ua || family(req.headers.get('User-Agent') || '') === claim.ua,
    '客户端家族不匹配',
    403,
  );
  check(refererAllowed(req.headers, claim.ref_hosts), '令牌来源不匹配', 403);
  check(
    site.fallback_mode === 'worker' && quotaAvailable(s),
    'Worker 安全配额已耗尽或兜底已关闭',
    503,
  );
  const target = expandSlots(claim, tail),
    headers = new Headers(claim.headers);
  for (const k of [
    'Range',
    'If-Range',
    'If-None-Match',
    'If-Modified-Since',
    'User-Agent',
    'Accept',
  ]) {
    const value = req.headers.get(k);
    if (value && !headers.has(k)) headers.set(k, value);
  }
  const {r, url} = await fetchMedia(target, headers, req.method);
  const type = r.headers.get('Content-Type') || '';
  if (
    req.method === 'GET' &&
    r.ok &&
    (claim.kind === 'Manifest' || isManifest(url) || /mpegurl|dash\+xml/i.test(type))
  ) {
    const content = await manifest(
      await structured(r),
      url,
      claim,
      env.MASTER_KEY,
      new URL(req.url).origin,
    );
    metrics.egress_bytes = new TextEncoder().encode(content).length;
    return rewritten(
      r,
      content,
      content.trimStart().startsWith('<')
        ? 'application/dash+xml'
        : 'application/vnd.apple.mpegurl',
    );
  }
  // 媒体正文直接交给运行时；统计来自响应头，以便 Range 和大文件不会触发逐块 JS 执行。
  const bytes = byteCount(r, req.method);
  if (
    s.config.worker_monthly_bytes_limit &&
    s.used.monthly + bytes > s.config.worker_monthly_bytes_limit
  ) {
    await r.body?.cancel();
    check(false, '剩余额度不足以传输此范围', 503, 'QUOTA_EXHAUSTED');
  }
  metrics.egress_bytes = bytes;
  const h = new Headers(r.headers);
  h.delete('Set-Cookie');
  h.set('Cache-Control', 'private, no-store');
  return new Response(r.body, {status: r.status, statusText: r.statusText, headers: h});
}
