// 构建期自动从 Git 远端或 CI 环境变量提取当前部署仓库，写入 build-meta.json 供面板免填自动识别。
import {execSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';

function parseRepoSlug(raw) {
  if (!raw) return '';
  const cleaned = String(raw).trim();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned)) {
    return cleaned.replace(/\.git$/, '');
  }
  const match = cleaned.match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i);
  return match ? match[1] : '';
}

function detectCurrentRepo() {
  const fromEnv =
    process.env.GITHUB_REPOSITORY ||
    process.env.WORKERS_CI_REPO ||
    (process.env.WORKERS_CI_REPO_OWNER && process.env.WORKERS_CI_REPO_NAME
      ? `${process.env.WORKERS_CI_REPO_OWNER}/${process.env.WORKERS_CI_REPO_NAME}`
      : '');
  if (fromEnv) return parseRepoSlug(fromEnv);
  try {
    const url = execSync('git config --get remote.origin.url', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return parseRepoSlug(url);
  } catch {
    return '';
  }
}

const current = detectCurrentRepo();
// 仅在独立部署仓库（非上游主模板仓库）中写入自动识别结果，避免污染上游模板仓
if (current && current.toLowerCase() !== 'great99mm/embyproxcent') {
  const owner = current.split('/')[0];
  const meta = {
    deploy_panel_repo: current,
    deploy_gateway_repo: `${owner}/emby-gateway`,
  };
  writeFileSync(
    new URL('../src/shared/build-meta.json', import.meta.url),
    JSON.stringify(meta, null, 2) + '\n',
  );
  console.log(`[stamp-build] 自动识别部署仓库: panel=${meta.deploy_panel_repo}, gateway=${meta.deploy_gateway_repo}`);
}
