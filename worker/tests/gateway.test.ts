import {it, expect, vi, afterEach} from 'vitest';
import {gzipSync} from 'node:zlib';
import {setup} from './harness';
import {now} from '../src/shared/base';
import {snapshot} from '../src/shared/config';
import {schedule} from '../src/shared/scheduler';
import {issue, unseal} from '../src/shared/crypto';
import {fetchMedia} from '../src/gateway/upstream';

afterEach(() => vi.unstubAllGlobals());
it('地区和 ASN、主备顺序、耗尽、过期与 Worker 上限', async () => {
  const h = setup();
  await h.login();
  const {item: site} = await h.site();
  const {item: a} = await h.node('主'),
    {item: b} = await h.node('备');
  h.sql.prepare("UPDATE nodes SET status='online',last_heartbeat_at=?").run(now());
  await h.data('routing-rules', 'POST', {name: '全局', priority: 0, primary_node_ids: [b.id]});
  await h.data('routing-rules', 'POST', {
    name: '站点规则',
    site_id: site.id,
    match_country: 'CN',
    match_region: 'GD',
    match_asns: [4134],
    primary_node_ids: [a.id],
    fallback_node_ids: [b.id],
  });
  const s = await snapshot(h.env.DB),
    loc = {site_id: site.id, country: 'CN', region: 'GD', asn: 4134};
  expect(schedule(s, loc).selected_node?.id).toBe(a.id);
  expect(schedule(s, {...loc, asn: 4837}).selected_node?.id).toBe(b.id);
  s.nodes.find((n) => n.id === a.id)!.used_bytes_cycle = 900;
  expect(schedule(s, loc)).toMatchObject({
    selected_node: {id: b.id},
    candidates: [
      {pool: 'primary', eligible: false},
      {pool: 'fallback', eligible: true},
    ],
  });
  s.nodes.find((n) => n.id === b.id)!.last_heartbeat_at = now() - 91;
  expect(schedule(s, loc).decision).toBe('worker_fallback');
  s.used.daily = s.config.worker_daily_req_limit;
  expect(schedule(s, loc).decision).toBe('rejected');
  h.sql.exec("UPDATE nodes SET status='exhausted'");
  await h.data('settings', 'PUT', {worker_daily_req_limit: 1});
  expect((await h.edge('/Videos/1/original.mkv')).status).toBe(302);
  expect((await h.edge('/Videos/1/original.mkv')).status).toBe(503);
  await h.drain();
});
it('节点选取支持权重、剩余比例、延迟和播放粘性', async () => {
  const h = setup();
  await h.login();
  const {item: a} = await h.node('A'),
    {item: b} = await h.node('B');
  h.sql
    .prepare(
      "UPDATE nodes SET status='online',last_heartbeat_at=?,last_rtt_ms=200,used_bytes_cycle=800",
    )
    .run(now());
  h.sql.prepare('UPDATE nodes SET last_rtt_ms=20,used_bytes_cycle=0 WHERE id=?').run(b.id);
  await h.data('routing-rules', 'POST', {name: '策略', primary_node_ids: [a.id, b.id]});
  const s = await snapshot(h.env.DB);
  for (const strategy of ['remaining_quota', 'lowest_rtt'] as const) {
    s.rules[0].strategy = strategy;
    expect(schedule(s, {}).selected_node?.id).toBe(b.id);
  }
  s.rules[0].strategy = 'weighted';
  const rng = vi.spyOn(Math, 'random').mockReturnValue(0);
  expect(schedule(s, {}, '同一会话').selected_node?.id).toBe(a.id);
  rng.mockReturnValue(0.99);
  expect(schedule(s, {}, '同一会话').selected_node?.id).toBe(a.id);
});
it('兜底令牌拒绝盗链及过期，原生播放器携带 Range 直接接收 206', async () => {
  const h = setup();
  await h.login();
  const {item: site} = await h.site();
  expect((await h.edge('https://unknown.example.com/foo')).status).toBe(404);
  const r = await h.edge('/emby/Videos/7/stream.mkv?Static=true', {
    headers: {'X-Emby-Token': 'emby-key'},
  });
  expect(r.status).toBe(302);
  const url = r.headers.get('Location')!,
    token = url.split('/').pop()!;
  const c = await unseal(h.env.MASTER_KEY, '__worker__', token);
  expect(c).toMatchObject({
    sid: site.id,
    ip: '203.0.113.0/24',
    url: 'https://origin.example.com/emby/Videos/7/stream.mkv?Static=true&api_key=emby-key',
  });
  expect((await h.edge(url, {headers: {'CF-Connecting-IP': '203.0.114.1'}})).status).toBe(403);
  expect((await h.edge(url, {headers: {Referer: 'https://third.example.com/'}})).status).toBe(403);
  expect(
    (await h.edge('/_ep/w/' + (await issue(h.env.MASTER_KEY, {...c, exp: now() - 1})))).status,
  ).toBe(403);
  const calls = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, opts) => {
    if (String(input).includes('dns-query'))
      return Response.json({Status: 0, Answer: [{type: 1, data: '8.8.8.8', TTL: 10}]});
    expect(new Headers(opts?.headers).get('Range')).toBe('bytes=10-14');
    return new Response('12345', {status: 206, headers: {'Content-Range': 'bytes 10-14/100'}});
  });
  const media = await h.edge(url, {
    headers: {Range: 'bytes=10-14', 'CF-Connecting-IP': '203.0.113.199'},
  });
  expect(media.status).toBe(206);
  expect(await media.text()).toBe('12345');
  expect(calls).toHaveBeenCalled();
  await h.drain();
  expect(await h.data('dashboard/overview')).toHaveProperty('total_worker_bytes', 5);
});
it('全局和站点策略拦截 IP、国家、下载器及 Origin', async () => {
  const h = setup();
  await h.login();
  const {item: s} = await h.site();
  await h.data('settings', 'PUT', {
    blocked_user_agents: ['wget'],
    blocked_countries: ['US'],
    ip_blacklist: ['203.0.114.0/24'],
  });
  await h.data('sites/' + s.id, 'PUT', {antihotlink: {ip_whitelist: ['203.0.113.0/24']}});
  const denied: Record<string, string>[] = [
    {'CF-Connecting-IP': '203.0.114.1'},
    {'User-Agent': 'Wget/1'},
    {Origin: 'null'},
  ];
  for (const opt of denied) {
    expect((await h.edge('/', {headers: opt})).status).toBe(403);
  }
  expect((await h.edge('/', {}, {country: 'US'})).status).toBe(403);
  await h.drain();
});
it('图片跨用户命中缓存，保留尺寸区分，绕过私有图片', async () => {
  const h = setup();
  await h.login();
  await h.site();
  const entries = new Map<string, Response>();
  vi.stubGlobal('caches', {
    default: {
      async match(k: string) {
        return entries.get(k)?.clone();
      },
      async put(k: string, r: Response) {
        entries.set(k, r);
      },
    },
  });
  const origin = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(
      async () =>
        new Response('poster', {headers: {'Content-Type': 'image/jpeg', 'Set-Cookie': 'hidden'}}),
    );
  const path = '/Items/1/Images/Primary?tag=123&maxWidth=32';
  expect((await h.edge(path + '&api_key=a')).headers.get('X-EP-Cache')).toBe('MISS');
  expect((await h.edge(path + '&X-Emby-Token=b&DeviceId=pad')).headers.get('X-EP-Cache')).toBe(
    'HIT',
  );
  expect((await h.edge(path.replace('32', '64'))).headers.get('X-EP-Cache')).toBe('MISS');
  expect((await h.edge('/Users/1/Images/Primary')).headers.get('X-EP-Cache')).toBe('BYPASS');
  expect(origin).toHaveBeenCalledTimes(3);
  expect([...entries.keys()].join(' ')).not.toMatch(/api_key|DeviceId|Emby-Token/i);
  expect([...entries.values()][0].headers.get('Set-Cookie')).toBeNull();
  await h.drain();
  expect(await h.data('dashboard/overview')).toMatchObject({
    img_cache_hits: 1,
    img_cache_misses: 2,
  });
});
it('gzip text/plain PlaybackInfo、HLS 子链接与三类播放事件', async () => {
  const h = setup();
  await h.login();
  await h.site();
  const data = {
    PlaySessionId: 'session',
    MediaSources: [
      {
        DirectStreamUrl: '/Videos/1/stream.mkv',
        TranscodingUrl: '/Videos/1/master.m3u8',
        Path: 'https://cdn.example.com/video',
        DeliveryUrl: '/subs.vtt',
      },
    ],
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (String(input).includes('dns-query'))
      return Response.json({Status: 0, Answer: [{type: 1, data: '8.8.8.8', TTL: 30}]});
    if (String(input).includes('/PlaybackInfo'))
      return new Response(Uint8Array.from(gzipSync(JSON.stringify(data))), {
        headers: {'Content-Type': 'text/plain', 'Content-Encoding': 'gzip'},
      });
    if (String(input).endsWith('.m3u8'))
      return new Response('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\nsegment.ts');
    return new Response(null, {status: 204});
  });
  const headers = {'X-Emby-Device-Id': 'ipad', 'User-Agent': 'Infuse/8'};
  const r = await h.edge('/Items/1/PlaybackInfo', {headers});
  const info = await r.json<typeof data>();
  for (const value of Object.values(info.MediaSources[0])) expect(value).toContain('/_ep/w/');
  const playlist = await h.edge(info.MediaSources[0].TranscodingUrl, {headers});
  const hls = await playlist.text();
  expect(hls.match(/\/_ep\/w\//g)?.length).toBe(2);
  const token = hls.split('\n').pop()!.split('/').pop()!;
  expect(await unseal(h.env.MASTER_KEY, '__worker__', token)).toMatchObject({
    url: 'https://origin.example.com/Videos/1/segment.ts',
    psid: 'session',
  });
  for (const [path, IsPaused] of [
    ['/Progress', true],
    ['', false],
    ['/Progress', false],
    ['/Stopped', false],
  ]) {
    const req = await h.edge('/Sessions/Playing' + path, {
      method: 'POST',
      headers,
      body: JSON.stringify({PlaySessionId: 'session', ItemId: '1', Item: {Name: '电影'}, IsPaused}),
    });
    expect(req.status).toBe(204);
  }
  await h.drain();
  expect(await h.data('dashboard/overview')).toMatchObject({real_plays: 1, active_devices: 1});
  expect(await h.data('analytics/devices')).toHaveProperty('clients.0.plays', 1);
  expect(await h.data('analytics/geo')).toHaveProperty('countries.0.plays', 1);
});
it('每跳重验公网目标并限制最多五次重定向', async () => {
  const f = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.redirect('https://1.1.1.1/again', 302));
  await expect(fetchMedia('https://8.8.8.8/x', new Headers(), 'GET')).rejects.toThrow('五跳');
  expect(f).toHaveBeenCalledTimes(6);
  f.mockImplementation(async () => Response.redirect('http://127.0.0.1/', 302));
  await expect(fetchMedia('https://8.8.8.8/x', new Headers(), 'GET')).rejects.toThrow('保留地址');
  f.mockImplementation(async () =>
    Response.json({Status: 0, Answer: [{type: 1, data: '10.0.0.1', TTL: 30}]}),
  );
  await expect(fetchMedia('https://private.example.com/x', new Headers(), 'GET')).rejects.toThrow(
    '非公网',
  );
});
