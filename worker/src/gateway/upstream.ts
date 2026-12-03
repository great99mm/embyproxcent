import ipaddr from 'ipaddr.js';
import {check, HttpError, readBytes} from '../shared/base';
import {publicUrl} from '../shared/network';

// 仅拼接已登记源站的路径；即使客户端路径以两个斜杠开头也不会替换主机。
export function upstreamUrl(origin: string, client: URL) {
  const target = new URL(origin);
  target.pathname = target.pathname.replace(/\/$/, '') + client.pathname;
  target.search = client.search;
  return target;
}
export function proxy(req: Request, target: URL) {
  const headers = new Headers(req.headers);
  for (const key of [...headers.keys()]) {
    if (
      key === 'host' ||
      key.startsWith('cf-') ||
      key.startsWith('x-forwarded-') ||
      key === 'forwarded'
    )
      headers.delete(key);
  }
  return fetch(target.href, {method: req.method, headers, body: req.body, redirect: 'manual'});
}
const verified = new Map<string, number>();
async function verifyName(host: string) {
  const name = host.replace(/^\[|\]$/g, '');
  if (ipaddr.isValid(name) || (verified.get(name) ?? 0) > Date.now()) return;
  // 对动态目标同时检查 A、AAAA；缓存只保留已通过的公网地址结果。
  const answers = await Promise.all(
    ['A', 'AAAA'].map(async (type) => {
      const r = await fetch(
        'https://cloudflare-dns.com/dns-query?name=' + encodeURIComponent(name) + '&type=' + type,
        {
          headers: {accept: 'application/dns-json'},
          redirect: 'manual',
          signal: AbortSignal.timeout(4000),
        },
      );
      check(r.ok, '上游 DNS 查询失败', 502);
      const dns = await r.json<{
        Status: number;
        Answer?: {type: number; data: string; TTL: number}[];
      }>();
      check(dns.Status === 0, '上游域名解析失败', 502);
      return (dns.Answer ?? []).filter((v) => v.type === 1 || v.type === 28);
    }),
  );
  const ips = answers.flat();
  check(
    ips.length &&
      ips.every((r) => ipaddr.isValid(r.data) && ipaddr.process(r.data).range() === 'unicast'),
    '上游域名包含非公网地址',
    403,
  );
  if (verified.size >= 2048) verified.delete(verified.keys().next().value!);
  verified.set(name, Date.now() + 1000 * Math.min(30, ...ips.map((v) => v.TTL)));
}
export async function fetchMedia(start: string, headers: Headers, method: string) {
  let url = publicUrl(start);
  for (let i = 0; i <= 5; i++) {
    await verifyName(url.hostname);
    const r = await fetch(url.href, {headers, method, redirect: 'manual'});
    if (![301, 302, 303, 307, 308].includes(r.status)) return {r, url};
    await r.body?.cancel();
    const loc = r.headers.get('Location');
    check(loc, '上游重定向没有目标', 502);
    const next = publicUrl(loc, url.href);
    if (next.origin !== url.origin) {
      // 重定向跨源时只携带播放所需的传输头。
      for (const k of [...headers.keys()])
        if (!['range', 'if-range', 'accept', 'user-agent'].includes(k)) headers.delete(k);
    }
    url = next;
  }
  throw new HttpError(502, '上游重定向超过五跳');
}
// fetch 实现可能已经自动解压，但仍保留 Content-Encoding。通过魔数区分两种响应。
export async function structured(r: Response) {
  const max = 2 * 1024 * 1024;
  let bytes = await readBytes(r.body, max);
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Response(bytes).body!.pipeThrough(new DecompressionStream('gzip'));
    bytes = await readBytes(stream, max);
  }
  return new TextDecoder().decode(bytes);
}
export function rewritten(r: Response, data: string, type: string) {
  const h = new Headers(r.headers);
  for (const k of ['Content-Length', 'Content-Encoding', 'Content-Range', 'ETag', 'Last-Modified'])
    h.delete(k);
  h.set('Content-Type', type);
  h.set('Cache-Control', 'private, no-store');
  return new Response(data, {status: r.status, headers: h});
}
export function byteCount(r: Response, method: string) {
  if (method === 'HEAD' || !r.ok) return 0;
  const range = r.headers.get('Content-Range')?.match(/^bytes (\d+)-(\d+)\/(?:\d+|\*)$/i);
  const n = range
    ? Number(range[2]) - Number(range[1]) + 1
    : Number(r.headers.get('Content-Length'));
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}
