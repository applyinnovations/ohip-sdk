import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SCRIPTS, git, run, tempDir } from './helpers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEKTON_DIR = path.join(REPO_ROOT, '.tekton');
const CACHE_SCRIPT = path.join(SCRIPTS, 'ci-cache.sh');

function runCacheShell(cwd, body, env = {}) {
  return run(
    'bash',
    [
      '-euo',
      'pipefail',
      '-c',
      `unset CI_CACHE_DIR CI_CACHE_ROOT npm_config_cache GOMODCACHE GOCACHE GOFLAGS\nsource "${CACHE_SCRIPT}"\n${body}`,
    ],
    { cwd, env },
  );
}

test('ci_cache_init resolves relative and absolute cache dirs, overrides inherited cache envs, and configures GOFLAGS', (t) => {
  const dir = tempDir(t);

  const rel = runCacheShell(
    dir,
    'export npm_config_cache=/stale/npm GOMODCACHE=/stale/mod GOCACHE=/stale/build\nci_cache_init .ci-cache\nprintf "%s|%s|%s|%s|%s\\n" "$CI_CACHE_ROOT" "$npm_config_cache" "$GOMODCACHE" "$GOCACHE" "$GOFLAGS"',
  );
  assert.equal(rel.status, 0, rel.stderr);
  const expectedRoot = path.join(dir, '.ci-cache');
  assert.equal(
    rel.stdout.trim(),
    [
      expectedRoot,
      path.join(expectedRoot, 'npm'),
      path.join(expectedRoot, 'go-mod'),
      path.join(expectedRoot, 'go-build'),
      '-gcflags=all=-dwarf=false',
    ].join('|'),
  );
  assert.ok(existsSync(path.join(expectedRoot, 'npm')));
  assert.ok(existsSync(path.join(expectedRoot, 'go-mod')));
  assert.ok(existsSync(path.join(expectedRoot, 'go-build')));

  const preserveGoFlags = runCacheShell(
    dir,
    'export GOFLAGS="-trimpath"\nci_cache_init .ci-cache\nprintf "%s\\n" "$GOFLAGS"',
  );
  assert.equal(preserveGoFlags.status, 0, preserveGoFlags.stderr);
  assert.equal(preserveGoFlags.stdout.trim(), '-trimpath -gcflags=all=-dwarf=false');

  const absRoot = path.join(dir, 'custom-abs-cache');
  const abs = runCacheShell(
    dir,
    `ci_cache_init "${absRoot}/"\nprintf "%s\\n" "$CI_CACHE_ROOT"`,
  );
  assert.equal(abs.status, 0, abs.stderr);
  assert.equal(abs.stdout.trim(), absRoot);

  const empty = runCacheShell(
    dir,
    'export CI_CACHE_DIR=.ci-cache\nci_cache_init ""\nprintf "%s\\n" "${CI_CACHE_ROOT:-unset}"',
  );
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout.trim(), 'unset');
});

test('ci_cache_clean removes ephemeral npm/go artifacts, preserves _cacache, and restores write bits', (t) => {
  const dir = tempDir(t);
  const cacheRoot = path.join(dir, '.ci-cache');
  mkdirSync(path.join(cacheRoot, 'npm', '_cacache', 'content-v2'), { recursive: true });
  mkdirSync(path.join(cacheRoot, 'npm', '_cacache', 'index-v5'), { recursive: true });
  mkdirSync(path.join(cacheRoot, 'npm', '_cacache', 'tmp'), { recursive: true });
  mkdirSync(path.join(cacheRoot, 'npm', '_logs'), { recursive: true });
  mkdirSync(path.join(cacheRoot, 'npm', '_npx'), { recursive: true });
  writeFileSync(path.join(cacheRoot, 'npm', '_cacache', 'content-v2', 'blob'), 'keep');
  writeFileSync(path.join(cacheRoot, 'npm', '_cacache', 'index-v5', 'idx'), 'keep');
  writeFileSync(path.join(cacheRoot, 'npm', '_cacache', 'tmp', 'partial'), 'drop');
  writeFileSync(path.join(cacheRoot, 'npm', '_logs', 'debug.log'), 'drop');
  writeFileSync(path.join(cacheRoot, 'npm', '_npx', 'pkg'), 'drop');
  writeFileSync(path.join(cacheRoot, 'npm', 'anonymous-cli-metrics.json'), '{}');
  writeFileSync(path.join(cacheRoot, 'npm', '_update-notifier-last-checked'), '1');

  const roModDir = path.join(cacheRoot, 'go-mod', 'example.com', 'mod@v1.0.0');
  mkdirSync(roModDir, { recursive: true });
  const roModFile = path.join(roModDir, 'mod.go');
  writeFileSync(roModFile, 'package mod\n');
  writeFileSync(path.join(cacheRoot, 'go-mod', 'partial.tmp'), 'drop');
  chmodSync(roModFile, 0o444);
  chmodSync(roModDir, 0o555);

  mkdirSync(path.join(cacheRoot, 'go-build', '00'), { recursive: true });
  writeFileSync(path.join(cacheRoot, 'go-build', '00', 'entry'), 'keep');
  writeFileSync(path.join(cacheRoot, 'go-build', '00', 'scratch.tmp'), 'drop');

  const res = runCacheShell(dir, 'ci_cache_init .ci-cache\nci_cache_clean');
  assert.equal(res.status, 0, res.stderr);

  assert.ok(existsSync(path.join(cacheRoot, 'npm', '_cacache', 'content-v2', 'blob')));
  assert.ok(existsSync(path.join(cacheRoot, 'npm', '_cacache', 'index-v5', 'idx')));
  assert.ok(!existsSync(path.join(cacheRoot, 'npm', '_cacache', 'tmp')));
  assert.ok(!existsSync(path.join(cacheRoot, 'npm', '_logs')));
  assert.ok(!existsSync(path.join(cacheRoot, 'npm', '_npx')));
  assert.ok(!existsSync(path.join(cacheRoot, 'npm', 'anonymous-cli-metrics.json')));
  assert.ok(!existsSync(path.join(cacheRoot, 'npm', '_update-notifier-last-checked')));
  assert.ok(!existsSync(path.join(cacheRoot, 'go-mod', 'partial.tmp')));
  assert.ok(existsSync(roModFile));
  assert.ok(existsSync(path.join(cacheRoot, 'go-build', '00', 'entry')));
  assert.ok(!existsSync(path.join(cacheRoot, 'go-build', '00', 'scratch.tmp')));
});

test('ci_cache_prune_stale resets npm and go-build caches only when stamps change or threshold trips', (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n');
  writeFileSync(path.join(dir, 'upstream.json'), '{"ref":"v26.2"}\n');

  const fakeBin = path.join(dir, 'bin');
  mkdirSync(fakeBin, { recursive: true });
  const fakeGo = path.join(fakeBin, 'go');
  writeFileSync(fakeGo, '#!/usr/bin/env bash\necho "go version ${FAKE_GO_VER:-go1.25.14} linux/amd64"\n', {
    mode: 0o755,
  });
  const env = { PATH: `${fakeBin}:${process.env.PATH}` };

  // Seed caches + stamps.
  let res = runCacheShell(
    dir,
    'ci_cache_init .ci-cache\necho npm-v1 > .ci-cache/npm/marker\necho go-v1 > .ci-cache/go-build/marker\nci_cache_write_stamps',
    env,
  );
  assert.equal(res.status, 0, res.stderr);

  // Matching stamps preserve both caches.
  res = runCacheShell(dir, 'ci_cache_init .ci-cache\nci_cache_prune_stale', env);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(existsSync(path.join(dir, '.ci-cache', 'npm', 'marker')));
  assert.ok(existsSync(path.join(dir, '.ci-cache', 'go-build', 'marker')));

  // Changing package-lock.json resets npm only.
  writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3,"bumped":true}\n');
  res = runCacheShell(dir, 'ci_cache_init .ci-cache\nci_cache_prune_stale\nci_cache_write_stamps', env);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!existsSync(path.join(dir, '.ci-cache', 'npm', 'marker')));
  assert.ok(existsSync(path.join(dir, '.ci-cache', 'go-build', 'marker')));

  // Changing upstream.json resets go-build only.
  writeFileSync(path.join(dir, '.ci-cache', 'npm', 'marker2'), 'npm-v2');
  writeFileSync(path.join(dir, 'upstream.json'), '{"ref":"v26.3"}\n');
  res = runCacheShell(dir, 'ci_cache_init .ci-cache\nci_cache_prune_stale\nci_cache_write_stamps', env);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(existsSync(path.join(dir, '.ci-cache', 'npm', 'marker2')));
  assert.ok(!existsSync(path.join(dir, '.ci-cache', 'go-build', 'marker')));

  // Changing Go version resets go-build.
  writeFileSync(path.join(dir, '.ci-cache', 'go-build', 'marker2'), 'go-v2');
  res = runCacheShell(
    dir,
    'ci_cache_init .ci-cache\nci_cache_prune_stale\nci_cache_write_stamps',
    { ...env, FAKE_GO_VER: 'go1.26.0' },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!existsSync(path.join(dir, '.ci-cache', 'go-build', 'marker2')));

  // Exceeding CI_CACHE_GO_BUILD_PRUNE_KB resets go-build even when stamps match.
  writeFileSync(path.join(dir, '.ci-cache', 'go-build', 'large.bin'), Buffer.alloc(64 * 1024));
  res = runCacheShell(
    dir,
    'ci_cache_init .ci-cache\nci_cache_prune_stale',
    { ...env, FAKE_GO_VER: 'go1.26.0', CI_CACHE_GO_BUILD_PRUNE_KB: '1' },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!existsSync(path.join(dir, '.ci-cache', 'go-build', 'large.bin')));
});

test('ci_cache_check_size enforces CI_CACHE_MAX_KB cap', (t) => {
  const dir = tempDir(t);
  const initRes = runCacheShell(dir, 'ci_cache_init .ci-cache');
  assert.equal(initRes.status, 0, initRes.stderr);
  writeFileSync(path.join(dir, '.ci-cache', 'go-build', 'payload.bin'), Buffer.alloc(64 * 1024));

  const pass = runCacheShell(dir, 'ci_cache_init .ci-cache\nci_cache_check_size', {
    CI_CACHE_MAX_KB: '2097152',
  });
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /ci-cache size: total=\d+ KiB/);

  const fail = runCacheShell(dir, 'ci_cache_init .ci-cache\nci_cache_check_size', {
    CI_CACHE_MAX_KB: '1',
  });
  assert.notEqual(fail.status, 0);
  assert.match(fail.stderr, /exceeds cap 1 KiB/);
});

test('.ci-cache is gitignored and excluded from package.json files', () => {
  const ignored = git(REPO_ROOT, 'check-ignore', '.ci-cache');
  assert.equal(ignored, '.ci-cache');

  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.ok(Array.isArray(pkg.files));
  assert.ok(!pkg.files.some((entry) => entry.includes('.ci-cache')));
});

test('Tekton ci.yaml and ci-main.yaml isolate ci-cache and ci-handoff ServiceAccounts and preserve velocity contracts', () => {
  const prYaml = readFileSync(path.join(TEKTON_DIR, 'ci.yaml'), 'utf8');
  const mainYaml = readFileSync(path.join(TEKTON_DIR, 'ci-main.yaml'), 'utf8');

  for (const [name, content] of [
    ['ci.yaml', prYaml],
    ['ci-main.yaml', mainYaml],
  ]) {
    assert.doesNotMatch(content, /volumeClaimTemplate/, `${name} must not declare PVCs`);
    assert.doesNotMatch(content, /local-nvme/, `${name} must not use local-nvme`);
    assert.match(content, /cancel-in-progress:\s*'true'/, `${name} must cancel in-progress runs`);
    const limitBlocks = [...content.matchAll(/limits:\s*\n(?:\s+\w+:\s*[^\n]+\n)+/g)];
    assert.ok(limitBlocks.length > 0, `${name} must declare memory limits`);
    for (const [block] of limitBlocks) {
      assert.doesNotMatch(block, /^\s+cpu:/m, `${name} must omit limits.cpu`);
    }
  }

  // PR pipeline: validate runs as ci-cache with restore-only Garage ci-cache.
  assert.match(prYaml, /pipelineTaskName:\s*validate\n\s+serviceAccountName:\s*ci-cache/);
  assert.match(prYaml, /hostUsers:\s*false/);
  assert.match(prYaml, /name:\s*CACHE_RESTORE_KEY,\s*value:\s*'npm-go-v1'/);
  assert.match(prYaml, /name:\s*CACHE_RESTORE_PATH,\s*value:\s*'\.ci-cache'/);
  assert.doesNotMatch(prYaml, /CACHE_SAVE_KEY/, 'PR runs must not save into ci-cache');
  assert.doesNotMatch(prYaml, /ci-handoff|CACHE_HANDOFF/, 'PR runs must not use ci-handoff');
  assert.match(prYaml, /CI_CACHE_DIR=\.ci-cache\s+scripts\/ci\/validate\.sh/);
  assert.match(prYaml, /secretName:\s*ci-cache/);

  // Main pipeline: validate stays on ci-handoff; warm-ci-cache is isolated on ci-cache.
  assert.match(mainYaml, /pipelineTaskName:\s*validate\n\s+serviceAccountName:\s*ci-handoff/);
  assert.match(mainYaml, /pipelineTaskName:\s*warm-ci-cache\n\s+serviceAccountName:\s*ci-cache/);
  assert.match(mainYaml, /pipelineTaskName:\s*publish-cache\n\s+serviceAccountName:\s*nix-cache-publisher/);

  const validateTaskBlock = mainYaml.match(/- name:\s*validate[\s\S]*?(?=\n\s+# Separate pod|\n\s+- name:\s*warm-ci-cache)/);
  assert.ok(validateTaskBlock, 'ci-main.yaml must define validate task');
  assert.match(validateTaskBlock[0], /CACHE_HANDOFF,\s*value:\s*'true'/);
  assert.match(validateTaskBlock[0], /workspace:\s*cache-handoff/);
  assert.doesNotMatch(validateTaskBlock[0], /workspace:\s*ci-cache/, 'validate must not mount ci-cache alongside ci-handoff');

  const warmTaskBlock = mainYaml.match(/- name:\s*warm-ci-cache[\s\S]*?(?=\n\s+# Push runs|\n\s+finally:)/);
  assert.ok(warmTaskBlock, 'ci-main.yaml must define warm-ci-cache task');
  assert.match(warmTaskBlock[0], /runAfter:\s*\n\s+-\s*validate/);
  assert.match(warmTaskBlock[0], /input:\s*"\{\{\s*event_type\s*\}\}"/);
  assert.match(warmTaskBlock[0], /name:\s*CACHE_RESTORE_KEY,\s*value:\s*'npm-go-v1'/);
  assert.match(warmTaskBlock[0], /name:\s*CACHE_RESTORE_PATH,\s*value:\s*'\.ci-cache'/);
  assert.match(warmTaskBlock[0], /name:\s*CACHE_SAVE_KEY,\s*value:\s*'npm-go-v1'/);
  assert.match(warmTaskBlock[0], /name:\s*CACHE_SAVE_PATH,\s*value:\s*'\.ci-cache'/);
  assert.match(warmTaskBlock[0], /workspace:\s*ci-cache/);
  assert.doesNotMatch(warmTaskBlock[0], /cache-handoff|CACHE_HANDOFF/, 'warm-ci-cache must not touch ci-handoff');
  assert.match(warmTaskBlock[0], /CI_CACHE_DIR=\.ci-cache\s+scripts\/ci\/warm-ci-cache\.sh/);
});
