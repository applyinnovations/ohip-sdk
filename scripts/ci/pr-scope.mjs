import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function normalizePath(filePath) {
  return String(filePath).trim().replaceAll('\\', '/').replace(/^\.\//, '');
}

export function classifyFile(rawPath) {
  const file = normalizePath(rawPath);
  if (!file) return null;

  if (
    file.endsWith('.md') ||
    file.startsWith('docs/') ||
    file === 'LICENSE' ||
    file === 'THIRD_PARTY_NOTICES.md'
  ) {
    return 'docs';
  }

  if (
    file.startsWith('.tekton/') ||
    file.startsWith('scripts/ci/') ||
    file.startsWith('test/ci/') ||
    file.startsWith('.github/') ||
    file === '.release-please-manifest.json' ||
    file === 'release-please-config.json'
  ) {
    return 'ci';
  }

  if (
    file.startsWith('src/typescript-fetch/') ||
    file.startsWith('test/typescript/') ||
    file.startsWith('templates/typescript-fetch/')
  ) {
    return 'ts';
  }

  if (
    file.startsWith('src/go/') ||
    file.startsWith('test/go/') ||
    file.startsWith('templates/go/')
  ) {
    return 'go';
  }

  return 'full';
}

function isGoOAuthOnlyFile(file) {
  return (
    file.startsWith('src/go/oauth/') ||
    file === 'test/go/authentication_middleware_test.go'
  );
}

function isTsMiddlewareOnlyFile(file) {
  return (
    file.startsWith('src/typescript-fetch/') ||
    file.startsWith('test/typescript/')
  );
}

export function classifyFiles(files) {
  const normalized = files.map(normalizePath).filter(Boolean);
  if (normalized.length === 0) {
    return {
      scope: 'full',
      specs: [],
      changedFiles: [],
      reason: 'no changed files detected; defaulting to full validation',
    };
  }

  const buckets = new Set();
  const tsFiles = [];
  const goFiles = [];
  for (const file of normalized) {
    const bucket = classifyFile(file);
    if (!bucket) continue;
    buckets.add(bucket);
    if (bucket === 'ts') tsFiles.push(file);
    if (bucket === 'go') goFiles.push(file);
  }

  if (buckets.has('full')) {
    return {
      scope: 'full',
      specs: [],
      changedFiles: normalized,
      reason: 'shared/generator/spec/config changes require full validation',
    };
  }

  if (buckets.has('ts') && buckets.has('go')) {
    return {
      scope: 'full',
      specs: [],
      changedFiles: normalized,
      reason: 'both TypeScript and Go SDK paths changed',
    };
  }

  if (buckets.has('ts')) {
    const middlewareOnly = tsFiles.length > 0 && tsFiles.every(isTsMiddlewareOnlyFile);
    return {
      scope: 'ts',
      specs: middlewareOnly ? ['oauth', 'crm'] : [],
      changedFiles: normalized,
      reason: middlewareOnly
        ? 'TypeScript middleware/test changes only'
        : 'TypeScript SDK template changes',
    };
  }

  if (buckets.has('go')) {
    const oauthOnly = goFiles.length > 0 && goFiles.every(isGoOAuthOnlyFile);
    return {
      scope: 'go',
      specs: oauthOnly ? ['oauth'] : [],
      changedFiles: normalized,
      reason: oauthOnly ? 'Go OAuth SDK changes only' : 'Go SDK changes only',
    };
  }

  if (buckets.has('ci')) {
    return {
      scope: 'ci',
      specs: [],
      changedFiles: normalized,
      reason: 'CI/workflow/release-metadata changes only',
    };
  }

  return {
    scope: 'docs',
    specs: [],
    changedFiles: normalized,
    reason: 'documentation-only changes',
  };
}

function runGit(cwd, args) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
  });
}

export function detectScope({
  mode = process.env.CI_PR_SCOPE || 'full',
  baseRef = process.env.CI_BASE_REF || 'origin/main',
  cwd = defaultRoot,
} = {}) {
  const normalizedMode = String(mode || 'full').trim();
  if (normalizedMode === 'full') {
    return {
      scope: 'full',
      specs: [],
      changedFiles: [],
      reason: 'CI_PR_SCOPE=full',
    };
  }

  if (normalizedMode !== 'changed') {
    return {
      scope: 'full',
      specs: [],
      changedFiles: [],
      reason: `unrecognized CI_PR_SCOPE="${normalizedMode}"; falling back to full validation`,
    };
  }

  const verifyBase = runGit(cwd, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
  if (verifyBase.status !== 0) {
    return {
      scope: 'full',
      specs: [],
      changedFiles: [],
      reason: `base ref "${baseRef}" unavailable; falling back to full validation`,
    };
  }

  const mergeBase = runGit(cwd, ['merge-base', baseRef, 'HEAD']);
  if (mergeBase.status !== 0 || !mergeBase.stdout.trim()) {
    return {
      scope: 'full',
      specs: [],
      changedFiles: [],
      reason: `merge-base with "${baseRef}" unavailable; falling back to full validation`,
    };
  }

  const diff = runGit(cwd, ['diff', '--name-only', '-z', mergeBase.stdout.trim(), 'HEAD']);
  if (diff.status !== 0) {
    return {
      scope: 'full',
      specs: [],
      changedFiles: [],
      reason: `git diff against "${baseRef}" failed; falling back to full validation`,
    };
  }

  const files = diff.stdout.split('\0').filter(Boolean);
  return classifyFiles(files);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const result = detectScope();
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    process.stdout.write(`${result.scope}\n`);
  }
}
