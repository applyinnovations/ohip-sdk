import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyFiles, detectScope } from '../../scripts/ci/pr-scope.mjs';
import { SCRIPTS, git, repositories, run } from './helpers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEKTON_DIR = path.join(REPO_ROOT, '.tekton');

test('classifyFiles routes docs-only changes to docs scope', () => {
  const result = classifyFiles([
    'README.md',
    'CHANGELOG.md',
    'docs/releasing.md',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
  ]);
  assert.equal(result.scope, 'docs');
  assert.deepEqual(result.specs, []);
});

test('classifyFiles routes CI, workflow, and release-metadata changes to ci scope', () => {
  const result = classifyFiles([
    '.tekton/ci.yaml',
    'scripts/ci/validate.sh',
    'test/ci/pr-scope.test.mjs',
    '.github/workflows/npm-publish.yml',
    '.release-please-manifest.json',
    'release-please-config.json',
    'README.md',
  ]);
  assert.equal(result.scope, 'ci');
  assert.deepEqual(result.specs, []);
});

test('classifyFiles routes TypeScript SDK changes to ts scope and narrows middleware/test edits', () => {
  for (const files of [
    ['src/typescript-fetch/authenticationMiddleware.ts'],
    ['test/typescript/cashierMappingMiddleware.test.cjs', 'README.md'],
  ]) {
    const result = classifyFiles(files);
    assert.equal(result.scope, 'ts', `expected ts for ${files.join(', ')}`);
    assert.deepEqual(result.specs, ['oauth', 'crm']);
  }

  const templateResult = classifyFiles([
    'templates/typescript-fetch/runtime.mustache',
    'scripts/ci/validate.sh',
  ]);
  assert.equal(templateResult.scope, 'ts');
  assert.deepEqual(templateResult.specs, []);
});

test('classifyFiles routes Go SDK changes to go scope and narrows oauth-only edits', () => {
  const oauthOnly = classifyFiles([
    'src/go/oauth/authentication_middleware.go',
    'test/go/authentication_middleware_test.go',
    'README.md',
  ]);
  assert.equal(oauthOnly.scope, 'go');
  assert.deepEqual(oauthOnly.specs, ['oauth']);

  const templateChange = classifyFiles(['templates/go/api.mustache']);
  assert.equal(templateChange.scope, 'go');
  assert.deepEqual(templateChange.specs, []);

  const sharedTestChange = classifyFiles(['test/go/exception_detail_type_test.go.tmpl']);
  assert.equal(sharedTestChange.scope, 'go');
  assert.deepEqual(sharedTestChange.specs, []);
});

test('classifyFiles routes mixed SDK, generator, config, and unknown changes to full scope', () => {
  for (const files of [
    ['src/typescript-fetch/authenticationMiddleware.ts', 'src/go/oauth/authentication_middleware.go'],
    ['patches/01-fix.patch'],
    ['upstream.json'],
    ['openapitools.json'],
    ['scripts/generate.mjs'],
    ['package.json'],
    ['package-lock.json'],
    ['tsconfig.json'],
    ['tsconfig.typescript-fetch.json'],
    ['flake.nix'],
    ['flake.lock'],
    ['unknown-file.txt'],
    [],
  ]) {
    const result = classifyFiles(files);
    assert.equal(result.scope, 'full', `expected full for ${files.join(', ') || '<empty>'}`);
  }
});

function commitFiles(work, files, message) {
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(work, relativePath);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }
  git(work, 'add', '--all');
  git(work, 'commit', '--quiet', '-m', message);
}

test('detectScope uses git merge-base against CI_BASE_REF and falls back safely', (t) => {
  const { work } = repositories(t);
  git(work, 'fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/ci-base');

  // Identical HEAD and base ref -> fail-safe full
  assert.equal(
    detectScope({ mode: 'changed', baseRef: 'origin/ci-base', cwd: work }).scope,
    'full',
  );

  // Full mode bypasses git inspection
  assert.equal(
    detectScope({ mode: 'full', baseRef: 'origin/does-not-exist', cwd: work }).scope,
    'full',
  );

  // Missing base ref in changed mode -> fail-safe full
  git(work, 'switch', '--quiet', '--create', 'docs-branch');
  commitFiles(work, { 'README.md': '# hello\n' }, 'docs update');
  assert.equal(
    detectScope({ mode: 'changed', baseRef: 'origin/missing-ref', cwd: work }).scope,
    'full',
  );

  // Valid base ref with docs-only commit -> docs
  assert.equal(
    detectScope({ mode: 'changed', baseRef: 'origin/ci-base', cwd: work }).scope,
    'docs',
  );

  // Add a CI file -> ci
  commitFiles(work, { '.tekton/ci.yaml': '# ci\n' }, 'ci update');
  assert.equal(
    detectScope({ mode: 'changed', baseRef: 'origin/ci-base', cwd: work }).scope,
    'ci',
  );

  // Add a Go OAuth file -> go with oauth spec
  commitFiles(work, { 'src/go/oauth/authentication_middleware.go': 'package oauth\n' }, 'go oauth');
  const goRes = detectScope({ mode: 'changed', baseRef: 'origin/ci-base', cwd: work });
  assert.equal(goRes.scope, 'go');
  assert.deepEqual(goRes.specs, ['oauth']);

  // Add a generator script -> full
  commitFiles(work, { 'scripts/generate.mjs': '// gen\n' }, 'generator');
  assert.equal(
    detectScope({ mode: 'changed', baseRef: 'origin/ci-base', cwd: work }).scope,
    'full',
  );
});

test('validate.sh fast-skips docs-only PRs without running build or test commands', (t) => {
  const { work } = repositories(t);
  mkdirSync(path.join(work, 'scripts', 'ci'), { recursive: true });
  writeFileSync(
    path.join(work, 'scripts', 'ci', 'pr-scope.mjs'),
    readFileSync(path.join(SCRIPTS, 'pr-scope.mjs')),
  );
  writeFileSync(
    path.join(work, 'scripts', 'ci', 'validate.sh'),
    readFileSync(path.join(SCRIPTS, 'validate.sh')),
    { mode: 0o755 },
  );
  git(work, 'add', '--all');
  git(work, 'commit', '--quiet', '-m', 'add ci scripts');
  git(work, 'push', '--quiet', 'origin', 'main');
  git(work, 'fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/ci-base');

  git(work, 'switch', '--quiet', '--create', 'pr-docs');
  commitFiles(work, { 'docs/notes.md': 'documentation change\n' }, 'docs only');

  const res = run('bash', [path.join(work, 'scripts', 'ci', 'validate.sh')], {
    cwd: work,
    env: {
      CI_PR_SCOPE: 'changed',
      CI_BASE_REF: 'origin/ci-base',
    },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /CI validation scope: docs/);
  assert.match(res.stdout, /skipping build and test suites/);
});

test('ci.yaml and ci-main.yaml omit CPU limits and configure PR vs main scoping', () => {
  const prYaml = readFileSync(path.join(TEKTON_DIR, 'ci.yaml'), 'utf8');
  const mainYaml = readFileSync(path.join(TEKTON_DIR, 'ci-main.yaml'), 'utf8');

  for (const [name, content] of [
    ['ci.yaml', prYaml],
    ['ci-main.yaml', mainYaml],
  ]) {
    const limitsBlock = content.match(/limits:\s*\n(?:\s+\w+:\s*[^\n]+\n)+/);
    assert.ok(limitsBlock, `${name} must declare memory limits`);
    assert.doesNotMatch(limitsBlock[0], /^\s+cpu:/m, `${name} must not set limits.cpu`);
    assert.match(content, /cancel-in-progress:\s*'true'/, `${name} must cancel in-progress runs`);
  }

  // PR pipeline stays always-running (no PaC path filters) and passes base ref + changed scope.
  assert.doesNotMatch(prYaml, /on-path-change/, 'ci.yaml must not skip via PaC path annotations');
  assert.doesNotMatch(prYaml, /on-cel-expression/, 'ci.yaml must keep sdk-test- always running');
  assert.match(prYaml, /name:\s*DEPTH,\s*value:\s*'0'/);
  assert.match(
    prYaml,
    /name:\s*ADDITIONAL_REFSPECS,\s*value:\s*'\+refs\/heads\/main:refs\/remotes\/origin\/ci-base'/,
  );
  assert.match(prYaml, /CI_PR_SCOPE=changed\s+CI_BASE_REF=origin\/ci-base/);

  // Main push pipeline always runs full validation and keeps publish-cache.
  assert.match(mainYaml, /CI_PR_SCOPE=full/);
  assert.match(mainYaml, /name:\s*publish-cache/);
});
