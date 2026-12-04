import {it, expect, vi} from 'vitest';
import {setup} from './harness';
import panel from '../src/panel-entry';
import {now} from '../src/shared/base';
import {sha, sign} from '../src/shared/crypto';
import {maintain} from '../src/panel/cron';

it('首次引导、Cookie、防跨站、只读 API Key 与密码失效', async () => {
  const h = setup();
  const secret = h.env.ADMIN_BOOTSTRAP_PASSWORD;
  delete h.env.ADMIN_BOOTSTRAP_PASSWORD;
  expect(await h.data('auth/me')).toMatchObject({needs_setup: true, authenticated: false});
  h.env.ADMIN_BOOTSTRAP_PASSWORD = secret;
  expect((await h.api('sites')).status).toBe(401);
  const r = await h.login();
  expect(r.headers.get('Set-Cookie')).toMatch(/HttpOnly; Secure; SameSite=Strict/);
  expect(await h.data('auth/me')).toMatchObject({role: 'admin'});
  const key = await h.data('auth/api-keys', 'POST', {name: '查看', role: 'readonly'});
  const headers = {Authorization: 'Bearer ' + key.raw_key, Cookie: ''};
  expect((await h.api('sites', 'GET', undefined, headers)).status).toBe(200);
  expect((await h.api('nodes', 'POST', {}, headers)).status).toBe(403);
  expect((await h.api('settings', 'PUT', {}, {Origin: 'https://other.example.com'})).status).toBe(
    403,
  );
  expect(await h.data('auth/api-keys')).toHaveProperty('items.0.name', '查看');
  await h.data('auth/api-keys/' + key.item.id, 'DELETE');
  expect((await h.api('sites', 'GET', undefined, headers)).status).toBe(401);
  await h.data('auth/password', 'PUT', {current_password: secret, new_password: 'changed-secret'});
  expect((await h.api('sites')).status).toBe(401);
  h.env.ADMIN_BOOTSTRAP_PASSWORD = 'changed-secret';
  await h.login();
  expect(await h.data('auth/logout', 'POST')).toEqual({logged_out: true});
  expect((await h.api('sites')).status).toBe(401);
});
it('五次失败锁定该地址，其他地址仍可登录', async () => {
  const h = setup();
  for (let i = 0; i < 5; i++)
    expect((await h.api('auth/login', 'POST', {password: 'wrong'})).status).toBe(401);
  expect((await h.api('auth/login', 'POST', {password: 'initial-secret'})).status).toBe(429);
  expect(
    (
      await h.api(
        'auth/login',
        'POST',
        {password: 'initial-secret'},
        {'CF-Connecting-IP': '203.0.113.3'},
      )
    ).status,
  ).toBe(200);
});
it('站点、节点、规则 CRUD、真实模拟与备份恢复', async () => {
  const h = setup();
  await h.login();
  const {item: site} = await h.site(),
    {item: n, raw_secret, config_toml, install_cmd} = await h.node();
  expect(config_toml).toContain(raw_secret);
  expect(install_cmd).toContain('install.sh');
  expect(install_cmd).toContain('--config-b64');
  expect(n).not.toHaveProperty('secret_enc');
  expect((await h.api('sites', 'POST', {...site, name: '重复'})).status).toBe(409);
  expect((await h.api('sites', 'POST', {...site, host: 'a.b.example.com'})).status).toBe(400);
  expect(await h.data('sites/' + site.id, 'PUT', {name: '新站点'})).toHaveProperty(
    'item.name',
    '新站点',
  );
  expect(await h.data('sites/' + site.id + '/purge-cache', 'POST')).toEqual({cache_version: 2});
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ServerName: 'Emby'}));
  expect(await h.data('sites/' + site.id + '/test', 'POST')).toMatchObject({
    reachable: true,
    server_name: 'Emby',
  });
  expect(await h.data('nodes/' + n.id + '/config')).toHaveProperty('config_toml', config_toml);
  expect(await h.data('nodes/' + n.id, 'PUT', {weight: 4})).toHaveProperty('item.weight', 4);
  const {item: rule} = await h.data('routing-rules', 'POST', {
    name: '电信',
    primary_node_ids: [n.id],
    match_country: 'CN',
    match_asns: '4134,4809',
  });
  await h.data('routing-rules/' + rule.id, 'PUT', {priority: 2});
  h.sql.prepare("UPDATE nodes SET last_heartbeat_at=?,status='online'").run(now());
  expect(
    await h.data('routing-rules/simulate', 'POST', {site_id: site.id, country: 'CN', asn: 4134}),
  ).toMatchObject({
    selected_node: {id: n.id},
    matched_rule: {id: rule.id},
    decision: 'node',
    candidates: [{pool: 'primary', eligible: true}],
  });
  await h.data('settings', 'PUT', {cf_api_token: 'secret-test-token', worker_daily_req_limit: 17});
  const backup = await h.data('backup/export');
  expect(JSON.stringify(backup)).not.toContain('secret-test-token');
  expect(JSON.stringify(backup)).not.toContain(raw_secret);
  await h.data('routing-rules/' + rule.id, 'DELETE');
  await h.data('sites/' + site.id, 'DELETE');
  expect(await h.data('backup/import', 'POST', backup)).toMatchObject({
    imported: {sites: 1, routing_rules: 1},
  });
  expect(await h.data('sites')).toHaveProperty('items.0.name', '新站点');
  expect(await h.data('routing-rules')).toHaveProperty('items.0.id', rule.id);
  await h.data('nodes/' + n.id, 'DELETE');
  expect((await h.api('nodes/' + n.id)).status).toBe(404);
});
it('签名、时间窗、旧密钥、重复报告及配额入账在一个事务内生效', async () => {
  const h = setup();
  await h.login();
  const {item: n, raw_secret: old} = await h.node(),
    {item: s} = await h.site();
  const {raw_secret: key} = await h.data('nodes/' + n.id + '/rotate-secret', 'POST', {
    grace_hours: 1,
  });
  await h.data('nodes/' + n.id, 'PUT', {billing_mode: 'bidirectional'});
  const payload = {
    report_seq: 1,
    uptime_sec: 1,
    version: '1',
    active_conns: 2,
    delta_egress_bytes: 600,
    delta_ingress_bytes: 300,
    delta_requests: 3,
    delta_errors_5xx: 1,
    by_site: [{site_id: s.id, egress_bytes: 600, ingress_bytes: 300, requests: 3}],
    active_sessions: [{site_id: s.id, psid: 'session', bytes: 2097152}],
  };
  async function send(
    secret: string,
    seq = 1,
    time = now(),
    nonce = 'aaaaaaaaaaaaaaaa',
    tamper = false,
  ) {
    const raw = JSON.stringify({...payload, report_seq: seq});
    const sig = await sign(
      secret,
      'control-hmac:' + n.id,
      [time, nonce, await sha(raw)].join('\n'),
    );
    return panel.fetch(
      new Request('https://panel.example.com/control/v1/heartbeat', {
        method: 'POST',
        body: tamper ? raw + ' ' : raw,
        headers: {
          'X-EP-Node-Id': n.id,
          'X-EP-Nonce': nonce,
          'X-EP-Ts': String(time),
          'X-EP-Sig': sig,
        },
      }),
      h.env,
    );
  }
  expect((await send(old, 1, now() - 61)).status).toBe(401);
  expect((await send(key, 1, now(), undefined, true)).status).toBe(401);
  expect(await (await send(old)).json()).toMatchObject({
    status: 'exhausted',
    quota_exhausted: true,
    key_version: 2,
  });
  expect((await send(old)).status).toBe(200);
  expect((await send(key, 2)).status).toBe(409);
  expect(await h.data('nodes')).toHaveProperty('items.0.used_bytes_cycle', 900);
  expect(await h.data('dashboard/overview')).toMatchObject({
    real_plays: 1,
    total_node_bytes: 600,
    exhausted_nodes: 1,
    total_requests: 3,
  });
  expect(await h.data('dashboard/traffic')).toHaveProperty('by_site.0.egress_bytes', 600);
  expect(await h.data('dashboard/heatmap')).toHaveProperty('cells.0.plays', 1);
  expect(await h.data('analytics/playbacks')).toHaveProperty('sessions.0.bytes_sent', 2097152);
  expect(await h.data('analytics/security-events')).toHaveProperty('events');
  expect(await h.data('nodes/' + n.id + '/reset-quota', 'POST')).toHaveProperty(
    'item.used_bytes_cycle',
    0,
  );
  expect(
    (await h.data('nodes/' + n.id + '/revoke-tokens', 'POST')).item.revoked_before,
  ).toBeGreaterThanOrEqual(now());
  h.sql.exec('UPDATE nodes SET secret_grace_until=1');
  expect((await send(old)).status).toBe(401);
  expect((await send(key, 2, now(), 'bbbbbbbbbbbbbbbb')).status).toBe(200);
});
it('巡检离线、月底重置、幂等归档和清理', async () => {
  const h = setup();
  await h.login();
  await h.node();
  const t = Date.UTC(2026, 1, 28) / 1000;
  h.sql
    .prepare(
      "UPDATE nodes SET quota_reset_day=31,cycle_start=?,used_bytes_cycle=100,status='exhausted'",
    )
    .run(t - 86400);
  await maintain(h.env, t);
  await maintain(h.env, t);
  expect(h.sql.prepare('SELECT used_bytes FROM quota_history').all()).toEqual([{used_bytes: 100}]);
  expect(await h.data('nodes')).toMatchObject({items: [{status: 'offline', used_bytes_cycle: 0}]});
});
it('地区规则支持多国家列表、通配符 *、空 ASN 模拟与优先级排序', async () => {
  const h = setup();
  await h.login();
  const nHk = (await h.node('HK-1')).item;
  const nGlobal = (await h.node('US-1')).item;
  h.sql.prepare("UPDATE nodes SET status='online',last_heartbeat_at=?").run(now());
  await h.data('routing-rules', 'POST', {
    name: '全球兜底',
    priority: 999,
    match_country: '*',
    primary_node_ids: [nGlobal.id],
    fallback_node_ids: [],
    strategy: 'priority',
  });
  await h.data('routing-rules', 'POST', {
    name: '港澳台专线',
    priority: 10,
    match_country: 'HK,TW,MO',
    primary_node_ids: [nHk.id],
    fallback_node_ids: [nGlobal.id],
    strategy: 'priority',
  });
  const list = await h.data('routing-rules');
  expect(list.items.map((r: {name: string}) => r.name)).toEqual(['港澳台专线', '全球兜底']);
  const twSim = await h.data('routing-rules/simulate', 'POST', {country: 'TW', asn: ''});
  expect(twSim).toMatchObject({decision: 'node', selected_node: {id: nHk.id}});
  const deSim = await h.data('routing-rules/simulate', 'POST', {country: 'DE', asn: ''});
  expect(deSim).toMatchObject({decision: 'node', selected_node: {id: nGlobal.id}});
});
it('推流机地址缺失协议头返回明确 400 而非 500，合法 HTTPS 地址可正常创建', async () => {
  const h = setup();
  await h.login();
  const bad = await h.api('nodes', 'POST', {
    name: '测试',
    endpoint_url: 'testt.covh.eu.org',
    region_tag: 'HK',
    monthly_quota_bytes: 1000,
  });
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({ok: false});
  const ok = await h.data('nodes', 'POST', {
    name: '测试',
    endpoint_url: 'https://testt.covh.eu.org',
    region_tag: 'HK',
    monthly_quota_bytes: 1000,
  });
  expect(ok.item.endpoint_url).toBe('https://testt.covh.eu.org');
  expect(ok.raw_secret).toBeTruthy();
  expect(ok.install_cmd).toContain(
    'https://raw.githubusercontent.com/great99mm/embyproxcent/main/install.sh',
  );
  expect(ok.install_cmd).toContain('--config-b64');
  const cfg = await h.data('settings');
  expect(cfg.settings.worker_monthly_bytes_limit).toBe(0);
  expect(cfg.settings.default_cache_ttl_sec).toBe(86400);
});
it('在线检查更新与触发 GitHub Actions 同步升级', async () => {
  const h = setup();
  await h.login();
  await h.data('settings', 'PUT', {
    upstream_repo: 'great99mm/embyproxcent',
    deploy_panel_repo: 'great99mm/emby-panel',
    deploy_gateway_repo: 'great99mm/emby-gateway',
    github_sync_token: 'ghp_test_sync_token',
  });
  const saved = await h.data('settings');
  expect(saved.settings.github_sync_token).toBe('');
  expect(saved.settings.github_sync_token_configured).toBe(true);

  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/commits/main')) {
      return Response.json({
        sha: '1234567890abcdef1234567890abcdef12345678',
        html_url: 'https://github.com/great99mm/embyproxcent/commit/1234567',
        commit: {message: 'feat: 新版本更新\n细节', committer: {date: '2026-12-04T00:00:00Z'}},
      });
    }
    if (url.includes('/runs?per_page=1')) {
      return Response.json({workflow_runs: [{status: 'completed', conclusion: 'success'}]});
    }
    if (url.endsWith('/dispatches') && init?.method === 'POST') {
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer ghp_test_sync_token');
      return new Response(null, {status: 204});
    }
    return new Response(null, {status: 404});
  });

  try {
    const status = await h.data('system/update-status');
    expect(status.has_update).toBe(true);
    expect(status.latest.short_sha).toBe('1234567');
    expect(status.repos.token_configured).toBe(true);
    expect(status.runs.panel.conclusion).toBe('success');

    const upgraded = await h.data('system/upgrade', 'POST', {targets: ['panel', 'gateway']});
    expect(upgraded.results).toHaveLength(2);
    expect(upgraded.results.every((r: {dispatched: boolean}) => r.dispatched)).toBe(true);
  } finally {
    spy.mockRestore();
  }
});
it('推流机日流量上限触发熔断并在次日巡检自动清零恢复', async () => {
  const h = setup();
  await h.login();
  const {item: n, raw_secret} = await h.data('nodes', 'POST', {
    name: '日限节点',
    endpoint_url: 'https://daily.example.com:2083',
    monthly_quota_bytes: 100000,
    daily_quota_bytes: 1000,
    cutoff_pct: 90,
  });
  const t = now();
  const payload = JSON.stringify({
    report_seq: 1,
    uptime_sec: 10,
    version: '0.2.0',
    active_conns: 1,
    delta_egress_bytes: 950,
    delta_ingress_bytes: 0,
    delta_requests: 1,
    delta_errors_5xx: 0,
    by_site: [],
    active_sessions: [],
  });
  const nonce = '1122334455667788';
  const sig = await sign(raw_secret, 'control-hmac:' + n.id, [t, nonce, await sha(payload)].join('\n'));
  const hb = await panel.fetch(
    new Request('https://panel.example.com/control/v1/heartbeat', {
      method: 'POST',
      body: payload,
      headers: {
        'X-EP-Node-Id': n.id,
        'X-EP-Nonce': nonce,
        'X-EP-Ts': String(t),
        'X-EP-Sig': sig,
      },
    }),
    h.env,
  );
  expect(await hb.json()).toMatchObject({status: 'exhausted', quota_exhausted: true});
  const simDay1 = await h.data('routing-rules/simulate', 'POST', {country: 'CN'});
  expect(simDay1.decision).toBe('worker_fallback');
  expect(simDay1.candidates[0]).toMatchObject({eligible: false, reason: '日流量已耗尽'});

  // 次日 UTC 零点后，巡检自动清零当日用量并恢复可用（月周期用量保留）
  const nextDay = t - (t % 86400) + 86400 + 10;
  h.sql.prepare('UPDATE nodes SET last_heartbeat_at=? WHERE id=?').run(nextDay - 10, n.id);
  await maintain(h.env, nextDay);
  const after = (await h.data('nodes')).items[0];
  expect(after.used_bytes_today).toBe(0);
  expect(after.used_bytes_cycle).toBe(950);
  expect(after.status).toBe('online');
});
it('未配置 Token 时自动通过公开 Atom 源检查更新，避免 Workers 共享 IP 触发 403', async () => {
  const h = setup();
  await h.login();
  const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Grit::Commit/abcdef1234567890abcdef1234567890abcdef12</id>
    <link type="text/html" rel="alternate" href="https://github.com/great99mm/embyproxcent/commit/abcdef1234567890abcdef1234567890abcdef12"/>
    <title>
      feat: Atom 免限流检测 &amp; 升级
    </title>
    <updated>2026-12-04T00:40:00Z</updated>
  </entry>
</feed>`;
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    expect(String(input)).toBe('https://github.com/great99mm/embyproxcent/commits/main.atom');
    return new Response(atomXml, {headers: {'Content-Type': 'application/atom+xml'}});
  });
  try {
    const status = await h.data('system/update-status');
    expect(status.check_error).toBeNull();
    expect(status.has_update).toBe(true);
    expect(status.latest).toMatchObject({
      short_sha: 'abcdef1',
      message: 'feat: Atom 免限流检测 & 升级',
      committed_at: '2026-12-04T00:40:00Z',
    });
  } finally {
    spy.mockRestore();
  }
});
it('留空部署仓库时，通过 Token 自动发现面板与网关仓库并一键触发升级', async () => {
  const h = setup();
  await h.login();
  await h.data('settings', 'PUT', {github_sync_token: 'ghp_auto_discover'});
  const dispatched: string[] = [];
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes('/user/repos')) {
      return Response.json([
        {full_name: 'great99mm/embyproxcent', name: 'embyproxcent'},
        {full_name: 'alice/my-emby-panel', name: 'my-emby-panel'},
        {full_name: 'alice/my-emby-gateway', name: 'my-emby-gateway'},
      ]);
    }
    if (url.endsWith('/commits/main')) {
      return Response.json({sha: 'f'.repeat(40), commit: {message: 'ok'}});
    }
    if (url.includes('/runs?per_page=1')) {
      return Response.json({workflow_runs: []});
    }
    if (url.endsWith('/dispatches') && init?.method === 'POST') {
      dispatched.push(url);
      return new Response(null, {status: 204});
    }
    return new Response(null, {status: 404});
  });
  try {
    const st = await h.data('system/update-status');
    expect(st.repos).toMatchObject({
      panel_repo: 'alice/my-emby-panel',
      gateway_repo: 'alice/my-emby-gateway',
      panel_auto_detected: true,
      gateway_auto_detected: true,
    });
    const up = await h.data('system/upgrade', 'POST', {});
    expect(up.results).toHaveLength(2);
    expect(up.results.every((r: {dispatched: boolean}) => r.dispatched)).toBe(true);
    expect(dispatched).toEqual([
      'https://api.github.com/repos/alice/my-emby-panel/actions/workflows/sync-upstream.yml/dispatches',
      'https://api.github.com/repos/alice/my-emby-gateway/actions/workflows/sync-upstream.yml/dispatches',
    ]);
  } finally {
    spy.mockRestore();
  }
});
it('源站可限定可用推流机范围（全部可用 / 仅勾选可用 / 空数组直走兜底）', async () => {
  const h = setup();
  await h.login();
  const nA = (await h.node('节点A')).item;
  const nB = (await h.node('节点B')).item;
  h.sql.prepare("UPDATE nodes SET status='online',last_heartbeat_at=?").run(now());
  await h.data('routing-rules', 'POST', {
    name: '全局默认优先A',
    priority: 1,
    primary_node_ids: [nA.id, nB.id],
    fallback_node_ids: [],
    strategy: 'priority',
  });
  const {item: site} = await h.data('sites', 'POST', {
    name: '限定片库',
    host: 'limit.example.com',
    upstream_url: 'https://origin.example.com',
    allowed_node_ids: [nB.id],
  });
  expect(site.allowed_node_ids).toEqual([nB.id]);

  // 虽然全局规则优先 A，但该源站仅勾选了 B，因此跳过 A 命中 B
  const simOnlyB = await h.data('routing-rules/simulate', 'POST', {site_id: site.id, country: 'CN'});
  expect(simOnlyB.selected_node?.id).toBe(nB.id);
  expect(simOnlyB.candidates.find((c: {node_id: string}) => c.node_id === nA.id)).toMatchObject({
    eligible: false,
    reason: '未在该源站可用推流机范围内',
  });

  // 设为勾选空数组 -> 跳过所有节点直接进入 Workers 兜底
  await h.data('sites/' + site.id, 'PUT', {allowed_node_ids: []});
  const simNone = await h.data('routing-rules/simulate', 'POST', {site_id: site.id, country: 'CN'});
  expect(simNone.decision).toBe('worker_fallback');

  // 恢复为 null（全部可用）-> 重新命中全局优先的 A
  await h.data('sites/' + site.id, 'PUT', {allowed_node_ids: null});
  const simAll = await h.data('routing-rules/simulate', 'POST', {site_id: site.id, country: 'CN'});
  expect(simAll.selected_node?.id).toBe(nA.id);
});
