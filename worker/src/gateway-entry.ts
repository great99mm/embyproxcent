import {check, failure, HttpError, body, now, type Env} from './shared/base';
import {snapshot, type Snapshot} from './shared/config';
import {clientInfo} from './shared/network';
import {access} from './gateway/security';
import {record, type Metrics} from './gateway/stats';
import {track} from './gateway/playback';
import {images} from './gateway/images';
import {dispatcher, fallback, playbackInfo} from './gateway/stream';
import {proxy, upstreamUrl} from './gateway/upstream';

const configs = new WeakMap<D1Database, {data: Snapshot; until: number}>();
async function configuration(db: D1Database) {
  const cached = configs.get(db);
  if (cached && cached.until > now()) return cached.data;
  const data = await snapshot(db);
  configs.set(db, {data, until: now() + data.config.config_cache_ttl_sec});
  return data;
}
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url),
      method = req.method,
      metrics: Metrics = {requests: 1};
    try {
      const s = await configuration(env.DB);
      const site = s.sites.find((v) => v.host === url.hostname && v.enabled);
      check(site, '未登记此站点', 404, 'UNKNOWN_SITE');
      const client = clientInfo(req);
      let denied: string | undefined;
      try {
        const security = access(req, site, s.config),
          d = {req, env, site, s, client, security, metrics};
        const path = url.pathname.replace(/^\/(?:emby|jellyfin)(?=\/)/i, '');
        const target = upstreamUrl(site.upstream_url, url),
          upstream = () => proxy(req, target);
        const cap = /^\/_ep\/w\/([^/]+)(\/.*)?$/.exec(path);
        if (cap) return await fallback(d, cap[1], cap[2] || '');
        check(!path.startsWith('/_ep/'), '令牌路径不存在', 404);
        if (/\/Images(?:\/|$)/i.test(path)) {
          const result = await images(req, ctx, site, s.config, upstream);
          const hit = result.headers.get('X-EP-Cache');
          if (hit === 'HIT') metrics.img_hits = 1;
          if (hit === 'MISS') metrics.img_misses = 1;
          return result;
        }
        const playback = /^\/Items\/([^/]+)\/PlaybackInfo\/?$/i.exec(path);
        if (playback) return await playbackInfo(await upstream(), target, d, playback[1]);
        const direct =
          /^\/(?:Videos\/([^/]+)\/(?:stream|original|master\.m3u8|main\.m3u8)|Audio\/([^/]+)(?:\/|$)|Items\/([^/]+)\/Download(?:\/|$))/i.exec(
            path,
          );
        if (direct && (method === 'GET' || method === 'HEAD')) {
          const route = await dispatcher(
            d,
            direct[1] || direct[2] || direct[3],
            url.searchParams.get('PlaySessionId') || '',
          );
          return new Response(null, {
            status: 302,
            headers: {Location: await route(target), 'Cache-Control': 'no-store'},
          });
        }
        const playing = /^\/Sessions\/Playing(?:\/(Progress|Stopped))?\/?$/i.exec(path);
        if (playing && method === 'POST') {
          const data = (await body(req.clone())) as Record<string, unknown>;
          const result = await upstream();
          const stopped = playing[1]?.toLowerCase() === 'stopped';
          if (result.ok && data && (!data.IsPaused || stopped)) {
            const item = data.Item as {Id?: string; Name?: string} | undefined;
            ctx.waitUntil(
              track(env.DB, site.id, req, client, {
                item: String(data.ItemId || item?.Id || ''),
                name: item?.Name,
                psid: String(data.PlaySessionId || ''),
                method: String(data.PlayMethod || ''),
                confirmed: !stopped,
                stopped,
              }),
            );
          }
          return result;
        }
        return await upstream();
      } catch (e) {
        if (e instanceof HttpError && e.status === 403) denied = e.message;
        throw e;
      } finally {
        record(env, ctx, site.id, req, client, metrics, denied);
        // 将本实例尚未刷入 D1 的访问即时反映到本轮缓存的安全配额。
        s.used.daily++;
        s.used.monthly += metrics.egress_bytes ?? 0;
      }
    } catch (e) {
      return failure(e);
    }
  },
} satisfies ExportedHandler<Env>;
