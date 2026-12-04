import {z} from 'zod';
import {body, check, now, stmt, success, type Env} from '../shared/base';
import {settings} from '../shared/config';
import {unwrap} from '../shared/crypto';
import buildMeta from '../shared/build-meta.json';
import currentVersion from '../shared/upstream-version.json';

const WORKFLOW_FILE = 'sync-upstream.yml';

interface GitHubCommit {
  sha: string;
  html_url?: string;
  commit?: {
    message?: string;
    committer?: {date?: string};
    author?: {date?: string};
  };
}

interface GitHubWorkflowRun {
  status?: string;
  conclusion?: string | null;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
}

function githubHeaders(token?: string): HeadersInit {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'embyproxcent-panel',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = 'Bearer ' + token;
  return headers;
}

function decodeXmlEntities(text: string) {
  return text
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&apos;', "'");
}

// 公开仓库的 Atom 源不占用 api.github.com 共享出口 IP 的 60次/小时 匿名限额。
async function fetchLatestCommitFromAtom(repo: string) {
  try {
    const resp = await fetch(`https://github.com/${repo}/commits/main.atom`, {
      headers: {
        Accept: 'application/atom+xml, application/xml, text/xml',
        'User-Agent': 'embyproxcent-panel',
      },
      signal: AbortSignal.timeout(6000),
    });
    if (!resp.ok) {
      return {
        latest: null,
        error: resp.status === 404 ? '上游仓库不存在或未公开' : `查询上游 Atom 源失败 (${resp.status})`,
      };
    }
    const xml = await resp.text();
    const entry = xml.match(/<entry>([\s\S]*?)<\/entry>/)?.[1];
    const sha = entry?.match(/Grit::Commit\/([0-9a-f]{40})/i)?.[1];
    if (!entry || !sha) {
      return {latest: null, error: '上游仓库提交记录解析失败'};
    }
    const rawTitle = entry.match(/<title[^>]*>([\s\S]*?)<\/title>/)?.[1] || '';
    const updated = entry.match(/<updated>([^<]+)<\/updated>/)?.[1]?.trim() || '';
    const link =
      entry.match(/<link[^>]*href="([^"]+)"/)?.[1] || `https://github.com/${repo}/commit/${sha}`;
    return {
      latest: {
        sha,
        short_sha: sha.slice(0, 7),
        message: decodeXmlEntities(rawTitle.trim()).split('\n')[0],
        committed_at: updated,
        html_url: link,
      },
      error: null,
    };
  } catch {
    return {latest: null, error: '连接 GitHub 检查更新超时'};
  }
}

async function fetchLatestCommit(repo: string, token?: string) {
  // 无 Token 时直接走免限流的公开 Atom 源，避开 Workers 共享 IP 的匿名 403 限流。
  if (!token) {
    return fetchLatestCommitFromAtom(repo);
  }
  try {
    const resp = await fetch(`https://api.github.com/repos/${repo}/commits/main`, {
      headers: githubHeaders(token),
      signal: AbortSignal.timeout(6000),
    });
    if (resp.status === 403 || resp.status === 429) {
      return fetchLatestCommitFromAtom(repo);
    }
    if (!resp.ok) {
      return {
        latest: null,
        error: resp.status === 404 ? '上游仓库不存在或无访问权限' : `GitHub 查询失败 (${resp.status})`,
      };
    }
    const data = await resp.json<GitHubCommit>();
    const firstLine = String(data.commit?.message || '').split('\n')[0];
    return {
      latest: {
        sha: data.sha,
        short_sha: data.sha.slice(0, 7),
        message: firstLine,
        committed_at: data.commit?.committer?.date || data.commit?.author?.date || '',
        html_url: data.html_url || `https://github.com/${repo}/commit/${data.sha}`,
      },
      error: null,
    };
  } catch {
    return fetchLatestCommitFromAtom(repo);
  }
}

async function fetchLatestRun(repo: string, token?: string) {
  // 未配置 Token 时跳过 Actions API 查询，避免 Workers 共享出口 IP 触发匿名限流。
  if (!repo || !token) return null;
  try {
    const resp = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=1`,
      {
        headers: githubHeaders(token),
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!resp.ok) return null;
    const data = await resp.json<{workflow_runs?: GitHubWorkflowRun[]}>();
    const run = data.workflow_runs?.[0];
    if (!run) return null;
    return {
      status: run.status || 'unknown',
      conclusion: run.conclusion ?? null,
      html_url: run.html_url || `https://github.com/${repo}/actions/workflows/${WORKFLOW_FILE}`,
      created_at: run.created_at || '',
      updated_at: run.updated_at || '',
    };
  } catch {
    return null;
  }
}

async function dispatchSync(repo: string, upstreamRepo: string, token: string) {
  const actions_url = `https://github.com/${repo}/actions/workflows/${WORKFLOW_FILE}`;
  try {
    const resp = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
      {
        method: 'POST',
        headers: {...githubHeaders(token), 'Content-Type': 'application/json'},
        body: JSON.stringify({
          ref: 'main',
          inputs: {upstream_repo: upstreamRepo, branch: 'main'},
        }),
        signal: AbortSignal.timeout(8000),
      },
    );
    if (resp.status === 204 || resp.ok) {
      return {repo, dispatched: true, actions_url};
    }
    const text = await resp.text().catch(() => '');
    const hint =
      resp.status === 404
        ? '未找到同步工作流（请确认仓库已包含 .github/workflows/sync-upstream.yml 且 Token 具有访问权限）'
        : resp.status === 401 || resp.status === 403
          ? 'GitHub Token 权限不足，需要授予对应仓库的 Actions: Write 权限'
          : `触发失败 (${resp.status})${text ? '：' + text.slice(0, 120) : ''}`;
    return {repo, dispatched: false, actions_url, error: hint};
  } catch {
    return {repo, dispatched: false, actions_url, error: '请求 GitHub Actions 超时'};
  }
}

// 通过已配置的 Fine-grained PAT 自动发现被授权的面板/网关部署仓库，免去用户手填。
async function discoverReposFromToken(token: string, upstreamRepo: string) {
  if (!token) return {panel: '', gateway: ''};
  try {
    const resp = await fetch('https://api.github.com/user/repos?per_page=100&sort=updated', {
      headers: githubHeaders(token),
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) return {panel: '', gateway: ''};
    const list = await resp.json<{full_name?: string; name?: string}[]>();
    const candidates = list
      .map((r) => ({full: String(r.full_name || ''), name: String(r.name || '').toLowerCase()}))
      .filter((r) => r.full && r.full.toLowerCase() !== upstreamRepo.toLowerCase());
    const panel =
      candidates.find((r) => r.name === 'emby-panel' || r.name.includes('panel'))?.full || '';
    const gateway =
      candidates.find((r) => r.name === 'emby-gateway' || r.name.includes('gateway'))?.full || '';
    return {panel, gateway};
  } catch {
    return {panel: '', gateway: ''};
  }
}

async function resolveDeployRepos(
  cfg: {upstream_repo: string; deploy_panel_repo: string; deploy_gateway_repo: string},
  token: string,
) {
  const upstreamRepo = cfg.upstream_repo || 'great99mm/embyproxcent';
  const needDiscover = !cfg.deploy_panel_repo || !cfg.deploy_gateway_repo;
  const discovered = needDiscover && token ? await discoverReposFromToken(token, upstreamRepo) : {panel: '', gateway: ''};
  const panelRepo = cfg.deploy_panel_repo || discovered.panel || buildMeta.deploy_panel_repo || '';
  const inferredGateway =
    panelRepo && panelRepo.includes('/') ? `${panelRepo.split('/')[0]}/emby-gateway` : '';
  const gatewayRepo =
    cfg.deploy_gateway_repo ||
    discovered.gateway ||
    buildMeta.deploy_gateway_repo ||
    inferredGateway;
  return {
    upstreamRepo,
    panelRepo,
    gatewayRepo,
    panelAutoDetected: !cfg.deploy_panel_repo && Boolean(panelRepo),
    gatewayAutoDetected: !cfg.deploy_gateway_repo && Boolean(gatewayRepo),
  };
}

export async function systemUpgrade(req: Request, env: Env, path: string) {
  if (path === 'system/update-status' && req.method === 'GET') {
    const cfg = await settings(env.DB);
    const token = cfg.github_sync_token
      ? await unwrap(env.MASTER_KEY, 'github-sync', cfg.github_sync_token).catch(() => '')
      : '';
    const resolved = await resolveDeployRepos(cfg, token);
    const [commitRes, panelRun, gatewayRun] = await Promise.all([
      fetchLatestCommit(resolved.upstreamRepo, token || undefined),
      fetchLatestRun(resolved.panelRepo, token || undefined),
      fetchLatestRun(resolved.gatewayRepo, token || undefined),
    ]);
    const currentSha = currentVersion.upstream_sha || '';
    const hasUpdate = Boolean(
      commitRes.latest && (!currentSha || commitRes.latest.sha !== currentSha),
    );
    return success({
      current: currentVersion,
      latest: commitRes.latest,
      check_error: commitRes.error,
      has_update: hasUpdate,
      repos: {
        upstream_repo: resolved.upstreamRepo,
        panel_repo: resolved.panelRepo,
        gateway_repo: resolved.gatewayRepo,
        panel_auto_detected: resolved.panelAutoDetected,
        gateway_auto_detected: resolved.gatewayAutoDetected,
        panel_actions_url: resolved.panelRepo
          ? `https://github.com/${resolved.panelRepo}/actions/workflows/${WORKFLOW_FILE}`
          : '',
        gateway_actions_url: resolved.gatewayRepo
          ? `https://github.com/${resolved.gatewayRepo}/actions/workflows/${WORKFLOW_FILE}`
          : '',
        token_configured: Boolean(token),
      },
      runs: {
        panel: panelRun,
        gateway: gatewayRun,
      },
    });
  }

  if (path === 'system/upgrade' && req.method === 'POST') {
    const input = z
      .object({
        targets: z.array(z.enum(['panel', 'gateway'])).min(1).max(2).optional(),
      })
      .parse(await body(req).catch(() => ({})));
    const cfg = await settings(env.DB);
    check(
      cfg.github_sync_token,
      '尚未配置 GitHub 同步 Token，请先在下方填写并保存，或点击直达链接前往 GitHub 手动运行工作流',
      400,
    );
    const token = await unwrap(env.MASTER_KEY, 'github-sync', cfg.github_sync_token);
    const resolved = await resolveDeployRepos(cfg, token);
    const wanted = input.targets ?? [
      ...(resolved.panelRepo ? (['panel'] as const) : []),
      ...(resolved.gatewayRepo ? (['gateway'] as const) : []),
    ];
    check(
      wanted.length > 0,
      '未能自动识别部署仓库，请在下方手动填写面板或网关部署仓库后重试',
      400,
    );

    const results = await Promise.all(
      wanted.map(async (target) => {
        const repo = target === 'panel' ? resolved.panelRepo : resolved.gatewayRepo;
        if (!repo) {
          return {
            target,
            repo: '',
            dispatched: false,
            actions_url: '',
            error: target === 'panel' ? '未识别到面板部署仓库' : '未识别到网关部署仓库',
          };
        }
        const res = await dispatchSync(repo, resolved.upstreamRepo, token);
        return {target, ...res};
      }),
    );

    await stmt(
      env.DB,
      "INSERT INTO security_events(created_at,type,detail) VALUES(?,'system_upgrade',?)",
      now(),
      results.map((r) => `${r.target}:${r.dispatched ? 'ok' : 'fail'}`).join(','),
    ).run();

    return success({results});
  }

  return null;
}
