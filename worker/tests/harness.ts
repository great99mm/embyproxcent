import {DatabaseSync, type SQLInputValue} from 'node:sqlite';
import {readdirSync, readFileSync} from 'node:fs';
import {expect} from 'vitest';
import panel from '../src/panel-entry';
import gateway from '../src/gateway-entry';
import {flush} from '../src/gateway/stats';
import type {Env} from '../src/shared/base';
import vector from './fixtures/dispatch-v2.json';

// 使用真实 SQLite 运行迁移、触发器和事务。仅适配 D1 调用形状，不模拟 SQL 结果。
export function setup() {
  const sql = new DatabaseSync(':memory:');
  const migDir = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file, migDir), 'utf8'));
  }
  class Statement {
    constructor(
      readonly query: string,
      readonly args: SQLInputValue[] = [],
    ) {}
    bind(...args: SQLInputValue[]) {
      return new Statement(this.query, args);
    }
    execute() {
      const s = sql.prepare(this.query);
      const results = s.all(...this.args);
      const changes = sql.prepare('SELECT changes() n').get()!.n;
      return {results, meta: {changes}};
    }
    async run() {
      return this.execute();
    }
    async first() {
      return this.execute().results[0] ?? null;
    }
    async all() {
      return this.execute();
    }
  }
  const db = {
    prepare: (s: string) => new Statement(s),
    async batch(stmts: Statement[]) {
      sql.exec('BEGIN');
      try {
        const r = stmts.map((s) => s.execute());
        sql.exec('COMMIT');
        return r;
      } catch (e) {
        sql.exec('ROLLBACK');
        throw e;
      }
    },
  };
  const env: Env = {
    DB: db as unknown as D1Database,
    MASTER_KEY: vector.node_secret,
    ADMIN_BOOTSTRAP_PASSWORD: 'initial-secret',
  };
  let cookie = '';
  const tasks: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      tasks.push(p);
    },
  } as ExecutionContext;
  const api = (
    path: string,
    method = 'GET',
    data?: unknown,
    headers: Record<string, string> = {},
  ) =>
    panel.fetch(
      new Request('https://panel.example.com/panel/api/v1/' + path, {
        method,
        headers: {'Content-Type': 'application/json', Cookie: cookie, ...headers},
        body: data === undefined ? undefined : JSON.stringify(data),
      }),
      env,
    );
  async function data(path: string, method = 'GET', payload?: unknown) {
    const r = await api(path, method, payload);
    const message = await r.json<{ok: boolean; data: Record<string, any>}>();
    expect(message).toMatchObject({ok: true});
    return message.data;
  }
  async function login() {
    const r = await api('auth/login', 'POST', {password: env.ADMIN_BOOTSTRAP_PASSWORD});
    expect(r.status).toBe(200);
    cookie = r.headers.get('Set-Cookie')!.split(';')[0];
    return r;
  }
  const edge = (
    path: string,
    opts: RequestInit = {},
    cf: Record<string, unknown> = {country: 'CN', asn: 4134},
  ) => {
    const req = new Request(new URL(path, 'https://watch.example.com').href, {
      ...opts,
      headers: {'CF-Connecting-IP': '203.0.113.15', ...opts.headers},
    });
    Object.defineProperty(req, 'cf', {value: cf});
    return gateway.fetch(req, env, ctx);
  };
  async function drain() {
    await flush(env.DB);
    await Promise.all(tasks.splice(0));
  }
  const site = () =>
    data('sites', 'POST', {
      name: '电影',
      host: 'watch.example.com',
      upstream_url: 'https://origin.example.com',
    });
  const node = (name = '香港') =>
    data('nodes', 'POST', {
      name,
      endpoint_url: 'https://node.example.com:2083',
      monthly_quota_bytes: 1000,
      cutoff_pct: 90,
    });
  return {sql, env, api, data, login, edge, drain, site, node, ctx};
}
