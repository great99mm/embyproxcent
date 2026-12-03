import {z} from 'zod';
import {body, rows, stmt, success, type Env} from '../shared/base';
import {
  encode,
  identifier,
  publicItem,
  ruleSchema,
  settings,
  settingsSchema,
  siteSchema,
  type Settings,
} from '../shared/config';
import {wrap} from '../shared/crypto';
import {insert} from './resources';

const visible = (s: Settings) => ({
  ...s,
  cf_api_token: '',
  cf_api_token_configured: !!s.cf_api_token,
  github_sync_token: '',
  github_sync_token_configured: !!s.github_sync_token,
});
async function updates(env: Env, patch: Partial<Settings>) {
  const entries = Object.entries(patch);
  return Promise.all(
    entries.map(async ([k, v]) => {
      // 表单回显留空代表保留已有凭证。停用校准可清空账号或关闭开关。
      if ((k === 'cf_api_token' || k === 'github_sync_token') && !v) return null;
      const stored =
        k === 'cf_api_token'
          ? await wrap(env.MASTER_KEY, 'graphql', String(v))
          : k === 'github_sync_token'
            ? await wrap(env.MASTER_KEY, 'github-sync', String(v))
            : v;
      return stmt(
        env.DB,
        'INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
        k,
        JSON.stringify(stored),
      );
    }),
  ).then((items) => items.filter((i): i is D1PreparedStatement => !!i));
}
export async function configuration(req: Request, env: Env, path: string) {
  if (path === 'settings' && req.method === 'GET')
    return success({settings: visible(await settings(env.DB))});
  if (path === 'settings' && req.method === 'PUT') {
    const input = z.record(z.unknown()).parse(await body(req));
    const changes = await updates(env, settingsSchema.partial().parse(input.settings ?? input));
    if (changes.length) await env.DB.batch(changes);
    return success({settings: visible(await settings(env.DB))});
  }
  if (path === 'backup/export' && req.method === 'GET') {
    const [sites, nodes, rules, s] = await Promise.all([
      rows(env.DB, 'SELECT * FROM sites'),
      rows(env.DB, 'SELECT * FROM nodes'),
      rows(env.DB, 'SELECT * FROM routing_rules'),
      settings(env.DB),
    ]);
    return success({
      version: 1,
      exported_at: new Date().toISOString(),
      sites: sites.map(publicItem),
      nodes_meta: nodes.map(publicItem),
      routing_rules: rules.map(publicItem),
      settings: visible(s),
    });
  }
  if (path === 'backup/import' && req.method === 'POST') {
    const backup = z
      .object({
        version: z.union([z.literal(1), z.literal('1')]),
        sites: z.array(siteSchema.extend({id: identifier})),
        routing_rules: z.array(ruleSchema.extend({id: identifier})),
        settings: settingsSchema.partial(),
      })
      .parse(await body(req));
    const changes = await updates(env, backup.settings);
    const statements = [
      ...backup.sites.map(({id, ...fields}) => insert(env.DB, 'sites', id, encode(fields), true)),
      ...backup.routing_rules.map(({id, ...fields}) =>
        insert(env.DB, 'routing_rules', id, encode(fields), true),
      ),
      ...changes,
    ];
    if (statements.length) await env.DB.batch(statements);
    return success({
      imported: {
        sites: backup.sites.length,
        routing_rules: backup.routing_rules.length,
        settings: changes.length,
      },
    });
  }
  return null;
}
