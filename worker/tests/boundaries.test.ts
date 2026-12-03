import {it, expect, vi} from 'vitest';
import {setup} from './harness';
import {maintain} from '../src/panel/cron';
import {expandSlots, manifest} from '../src/gateway/manifest';
import {unseal, type DispatchClaimV2} from '../src/shared/crypto';
import vector from './fixtures/dispatch-v2.json';

it('DASH 继承表示层模板，数值分片只能在已签发的路径内展开', async () => {
  const claim: DispatchClaimV2 = {
    ...JSON.parse(vector.plaintext),
    nid: '__worker__',
    url: 'https://origin.example.com/film/list.mpd',
    kind: 'Manifest',
  };
  const mpd =
    '<MPD><Period><AdaptationSet><SegmentTemplate media="$RepresentationID$/$Number%03d$.m4s"/><Representation id="high"/></AdaptationSet></Period></MPD>';
  const xml = await manifest(
    mpd,
    new URL(claim.url),
    claim,
    vector.node_secret,
    'https://watch.example.com',
  );
  const match = xml.match(/\/_ep\/w\/([A-Za-z0-9_-]+)\/v0-\$Number%03d\$/)!;
  const segment = await unseal(vector.node_secret, '__worker__', match[1]);
  expect(expandSlots(segment, '/v0-003')).toBe('https://origin.example.com/film/high/003.m4s');
  expect(() => expandSlots(segment, '/v0-../bad')).toThrow();
});
it('按配置校准上一小时的真实 Worker 请求数，可重复运行', async () => {
  const h = setup();
  await h.login();
  const token = 'local-test-token',
    time = Date.UTC(2026, 10, 17, 12, 15) / 1000;
  const f = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(String(url)).toBe('https://api.cloudflare.com/client/v4/graphql');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ' + token);
    return Response.json({
      data: {viewer: {accounts: [{workersInvocationsAdaptive: [{sum: {requests: 73}}]}]}},
    });
  });
  await maintain(h.env, time);
  expect(f).not.toHaveBeenCalled();
  await h.data('settings', 'PUT', {
    cf_account_id: '1'.repeat(32),
    cf_api_token: token,
    cf_graphql_enabled: true,
  });
  await maintain(h.env, time);
  await maintain(h.env, time);
  expect(h.sql.prepare('SELECT scope_type,requests FROM traffic_hourly').all()).toEqual([
    {scope_type: 'worker', requests: 73},
  ]);
});
it('网关传递 WebSocket 握手请求与原始上游响应', async () => {
  const h = setup();
  await h.login();
  await h.site();
  const upstream = new Response(null);
  const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(upstream);
  const r = await h.edge('/embywebsocket?api_key=a', {
    headers: {Connection: 'Upgrade', Upgrade: 'websocket'},
  });
  expect(r).toBe(upstream);
  expect(f.mock.calls[0][0]).toBe('https://origin.example.com/embywebsocket?api_key=a');
  expect(new Headers(f.mock.calls[0][1]?.headers).get('Upgrade')).toBe('websocket');
  await h.drain();
});
it('设备活跃与流量按请求阈值和定时器入库', async () => {
  const h = setup();
  await h.login();
  await h.site();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null));
  vi.useFakeTimers();
  try {
    for (let i = 0; i < 99; i++) await h.edge('/System/Info/Public');
    expect(h.sql.prepare('SELECT count(*) n FROM traffic_hourly').get()?.n).toBe(0);
    await h.edge('/System/Info/Public');
    await h.drain();
    expect(
      h.sql.prepare("SELECT requests FROM traffic_hourly WHERE scope_type='worker'").get()
        ?.requests,
    ).toBe(100);
    await h.edge('/System/Info/Public', {headers: {'X-Emby-Device-Id': 'd'}});
    await vi.advanceTimersByTimeAsync(25000);
    await h.drain();
    expect(h.sql.prepare('SELECT device_id FROM devices').get()?.device_id).toBe('d');
  } finally {
    vi.useRealTimers();
  }
});
