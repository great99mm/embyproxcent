import {readdirSync, readFileSync} from 'node:fs';
import {build} from 'esbuild';
import {Miniflare, Response as UpstreamResponse} from 'miniflare';
import {unstable_splitSqlQuery} from 'wrangler';
import {expect, it} from 'vitest';
import vector from './fixtures/dispatch-v2.json';

it('workerd 实际执行共享 D1 的双入口、迁移与 Range 兜底', async () => {
  const bundle = await build({
    entryPoints: ['src/panel-entry.ts', 'src/gateway-entry.ts'],
    outdir: 'dist',
    bundle: true,
    format: 'esm',
    target: 'es2022',
    write: false,
  });
  const bindings = {MASTER_KEY: vector.node_secret, ADMIN_BOOTSTRAP_PASSWORD: 'local-test'};
  // DNS 与上游均接入本地服务，使集成测试仅使用环回网络。
  const mf = new Miniflare({
    cf: false,
    workers: bundle.outputFiles.map((file) => ({
      name: file.path.includes('panel-entry') ? 'panel' : 'gateway',
      modules: true,
      script: file.text,
      compatibilityDate: '2025-10-01',
      bindings,
      d1Databases: {DB: 'shared'},
      outboundService: async (req) => {
        if (new URL(req.url).hostname === 'cloudflare-dns.com')
          return UpstreamResponse.json({Status: 0, Answer: [{type: 1, data: '8.8.8.8', TTL: 15}]});
        expect(req.headers.get('range')).toBe('bytes=3-5');
        return new UpstreamResponse('def', {
          status: 206,
          headers: {'Content-Range': 'bytes 3-5/10'},
        });
      },
    })),
  });
  try {
    const db = await mf.getD1Database('DB', 'panel');
    const migDir = new URL('../migrations/', import.meta.url);
    for (const file of readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort()) {
      const migration = readFileSync(new URL(file, migDir), 'utf8');
      await db.batch(unstable_splitSqlQuery(migration).map((sql) => db.prepare(sql)));
    }
    const panel = await mf.getWorker('panel'),
      gateway = await mf.getWorker('gateway');
    const prefix = 'https://panel.example.com/panel/api/v1/';
    const login = await panel.fetch(prefix + 'auth/login', {
      method: 'POST',
      body: JSON.stringify({password: 'local-test'}),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const site = await panel.fetch(prefix + 'sites', {
      method: 'POST',
      headers: {cookie},
      body: JSON.stringify({
        name: '本地测试',
        host: 'film.example.com',
        upstream_url: 'https://origin.example.com',
      }),
    });
    expect(site.status).toBe(200);
    const headers = {'CF-Connecting-IP': '203.0.113.15', Range: 'bytes=3-5'};
    const dest = await gateway.fetch('https://film.example.com/Videos/1/original.mkv', {
      headers,
      redirect: 'manual',
    });
    expect(dest.status).toBe(302);
    const stream = await gateway.fetch(dest.headers.get('Location')!, {headers});
    expect(stream.status).toBe(206);
    expect(await stream.text()).toBe('def');
  } finally {
    await mf.dispose();
  }
}, 30000);
