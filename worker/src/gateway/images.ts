import type {Site, Settings} from '../shared/config';

// URL 中只保留图像表现参数；身份、设备和令牌不会进入共享缓存键。
export function imageKey(url: URL, site: Site, settings: Settings, accept = '') {
  const key = new URL(url.origin);
  key.pathname =
    '/_ep/image/' +
    site.id +
    '/' +
    settings.cache_version +
    '/' +
    site.cache_version +
    url.pathname;
  for (const [k, v] of url.searchParams) {
    if (
      [
        'tag',
        'maxwidth',
        'maxheight',
        'width',
        'height',
        'quality',
        'format',
        'fillwidth',
        'fillheight',
        'index',
        'imagetype',
        'backgroundcolor',
        'foregroundlayer',
        'unplayedcount',
        'percentplayed',
        'addplayedindicator',
      ].includes(k.toLowerCase())
    )
      key.searchParams.append(k.toLowerCase(), v);
  }
  key.searchParams.set('_accept', accept);
  key.searchParams.sort();
  return key.href;
}
export async function images(
  req: Request,
  ctx: ExecutionContext,
  site: Site,
  settings: Settings,
  upstream: () => Promise<Response>,
) {
  const url = new URL(req.url);
  const use =
    site.cache_enabled &&
    req.method === 'GET' &&
    !req.headers.has('Range') &&
    !/\/(?:users|sessions)\//i.test(url.pathname);
  const key = imageKey(url, site, settings, req.headers.get('Accept') || '');
  const marked = (r: Response, mode: string) => {
    const out = new Response(r.body, r);
    out.headers.set('X-EP-Cache', mode);
    return out;
  };
  if (!use) return marked(await upstream(), 'BYPASS');
  const hit = await caches.default.match(key);
  if (hit) return marked(hit, 'HIT');
  const r = await upstream();
  if (r.status !== 200 || !/^image\//i.test(r.headers.get('Content-Type') || ''))
    return marked(r, 'BYPASS');
  const out = marked(r, 'MISS');
  out.headers.delete('Set-Cookie');
  const ttl =
    site.cache_ttl_sec ||
    settings.default_cache_ttl_sec ||
    (new URL(key).searchParams.has('tag') ? 2592000 : 86400);
  out.headers.set('Cache-Control', 'public, max-age=' + ttl);
  ctx.waitUntil(caches.default.put(key, out.clone()));
  return out;
}
