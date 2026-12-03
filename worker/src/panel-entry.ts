import {failure, HttpError, type Env} from './shared/base';
import {analytics} from './panel/analytics';
import {authenticate} from './panel/auth';
import {heartbeat} from './panel/heartbeat';
import {resources} from './panel/resources';
import {configuration} from './panel/settings';
import {systemUpgrade} from './panel/upgrade';
import {maintain} from './panel/cron';

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      const path = new URL(req.url).pathname;
      if (path === '/control/v1/heartbeat') return await heartbeat(req, env);
      if (path.startsWith('/panel/api/v1/')) {
        const route = path.slice('/panel/api/v1/'.length);
        const response =
          (await authenticate(req, env, route)) ??
          (await resources(req, env, route)) ??
          (await analytics(req, env.DB, route)) ??
          (await configuration(req, env, route)) ??
          (await systemUpgrade(req, env, route));
        if (response) return response;
      } else if (!path.startsWith('/control/') && !path.startsWith('/panel/api/') && env.ASSETS)
        return await env.ASSETS.fetch(req);
      throw new HttpError(404, '接口不存在', 'NOT_FOUND');
    } catch (e) {
      return failure(e);
    }
  },
  async scheduled(event: ScheduledController, env: Env) {
    await maintain(env, Math.floor(event.scheduledTime / 1000));
  },
} satisfies ExportedHandler<Env>;
