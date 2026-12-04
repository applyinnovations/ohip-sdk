import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SCRIPTS, run, tempDir } from './helpers.mjs';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const TEKTON_DIR = path.join(REPO_ROOT, '.tekton');
const PACK = path.join(SCRIPTS, 'pack-staged-artifacts.sh');
const FETCH = path.join(SCRIPTS, 'fetch-staged-oci.sh');
const UNPACK = path.join(SCRIPTS, 'unpack-staged-artifacts.py');

// Converts a single-layer docker-archive tar into an OCI image layout using
// stdlib Python so tests run both with and without skopeo installed.
function dockerArchiveToOci(archivePath, ociDir, { compress = false } = {}) {
  const script = `
import gzip, hashlib, json, pathlib, sys, tarfile
archive, oci_dir, compress = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), sys.argv[3] == "1"
blobs = oci_dir / "blobs" / "sha256"
blobs.mkdir(parents=True, exist_ok=True)
with tarfile.open(archive, "r:*") as tf:
    m = json.loads(tf.extractfile("manifest.json").read().decode())
    cfg = tf.extractfile(m[0]["Config"]).read()
    layer = tf.extractfile(m[0]["Layers"][0]).read()
if compress:
    layer = gzip.compress(layer)
def put(data):
    h = hashlib.sha256(data).hexdigest()
    (blobs / h).write_bytes(data)
    return f"sha256:{h}", len(data)
cd, cs = put(cfg)
ld, ls = put(layer)
man = json.dumps({"schemaVersion": 2, "config": {"digest": cd, "size": cs}, "layers": [{"digest": ld, "size": ls}]}).encode()
md, ms = put(man)
(oci_dir / "oci-layout").write_text('{"imageLayoutVersion":"1.0.0"}')
(oci_dir / "index.json").write_text(json.dumps({"schemaVersion": 2, "manifests": [{"digest": md, "size": ms}]}))
`;
  const res = run('python3', [
    '-I',
    '-c',
    script,
    archivePath,
    ociDir,
    compress ? '1' : '0',
  ]);
  assert.equal(res.status, 0, res.stderr);
}

function makeCustomOci(ociDir, buildLayerPy) {
  const script = `
import hashlib, io, json, pathlib, sys, tarfile
oci_dir = pathlib.Path(sys.argv[1])
buf = io.BytesIO()
with tarfile.open(fileobj=buf, mode="w") as tf:
${buildLayerPy
  .split('\n')
  .map((l) => `    ${l}`)
  .join('\n')}
layer = buf.getvalue()
blobs = oci_dir / "blobs" / "sha256"
blobs.mkdir(parents=True, exist_ok=True)
ld = hashlib.sha256(layer).hexdigest()
(blobs / ld).write_bytes(layer)
man = json.dumps({"schemaVersion": 2, "layers": [{"digest": f"sha256:{ld}", "size": len(layer)}]}).encode()
md = hashlib.sha256(man).hexdigest()
(blobs / md).write_bytes(man)
(oci_dir / "index.json").write_text(json.dumps({"schemaVersion": 2, "manifests": [{"digest": f"sha256:{md}"}]}))
print(blobs / ld)
`;
  const res = run('python3', ['-I', '-c', script, ociDir]);
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
}

test('pack and unpack round-trip release artifacts (uncompressed, gzip, and skopeo)', (t) => {
  const dir = tempDir(t);
  const out = path.join(dir, 'out');
  mkdirSync(out);
  const goTags = 'go/rsv/v3.0.2\ngo/blk/v3.0.2\n';
  const bundle = Buffer.from('# v2 git bundle\nfake-bundle-bytes\n');
  const tgz = Buffer.from('fake-gzip-tarball-bytes-0123456789');
  const tgzName = 'applyinnovations-ohip-sdk-3.0.2.tgz';
  writeFileSync(path.join(out, 'go-tags'), goTags);
  writeFileSync(path.join(out, 'go-modules.bundle'), bundle);
  writeFileSync(path.join(out, tgzName), tgz);

  const packed = run('bash', [PACK, 'release', out]);
  assert.equal(packed.status, 0, packed.stderr);
  const link = path.join(out, '.nix-result');
  assert.ok(lstatSync(link).isSymbolicLink());
  const archive = realpathSync(link);
  assert.match(path.basename(archive), /^[0-9a-f]{32}-release\.tar$/);
  assert.equal(statSync(archive).mode & 0o111, 0);

  for (const compress of [false, true]) {
    const oci = path.join(dir, `oci-${compress}`);
    const extracted = path.join(dir, `extracted-${compress}`);
    dockerArchiveToOci(archive, oci, { compress });
    const up = run('python3', ['-I', UNPACK, 'release', oci, extracted]);
    assert.equal(up.status, 0, up.stderr);
    assert.equal(readFileSync(path.join(extracted, 'go-tags'), 'utf8'), goTags);
    assert.deepEqual(
      readFileSync(path.join(extracted, 'go-modules.bundle')),
      bundle,
    );
    assert.deepEqual(readFileSync(path.join(extracted, tgzName)), tgz);
  }

  const whichSkopeo = run('sh', ['-c', 'command -v skopeo']);
  if (whichSkopeo.status === 0) {
    const policy = path.join(dir, 'policy.json');
    writeFileSync(
      policy,
      '{"default":[{"type":"insecureAcceptAnything"}]}\n',
    );
    const skOci = path.join(dir, 'skopeo-oci');
    const cp = run('skopeo', [
      '--policy',
      policy,
      'copy',
      `docker-archive:${archive}`,
      `oci:${skOci}`,
    ]);
    assert.equal(cp.status, 0, cp.stderr);
    const skOut = path.join(dir, 'skopeo-extracted');
    const up = run('python3', ['-I', UNPACK, 'release', skOci, skOut]);
    assert.equal(up.status, 0, up.stderr);
    assert.deepEqual(readFileSync(path.join(skOut, tgzName)), tgz);
  }
});

test('pack and unpack round-trip upstream-watch artifacts for current, failed, and passed', (t) => {
  const cases = [
    {
      name: 'current',
      files: { status: 'current\n', release: '26.2\n', ref: 'v26.2\n' },
    },
    {
      name: 'failed',
      files: {
        status: 'failed\n',
        release: '26.3\n',
        ref: 'v26.3\n',
        commit: `${'a'.repeat(40)}\n`,
      },
    },
    {
      name: 'passed',
      files: {
        status: 'passed\n',
        release: '26.3\n',
        ref: 'v26.3\n',
        commit: `${'b'.repeat(40)}\n`,
        'update.bundle': '# v2 git bundle\ncandidate\n',
      },
    },
  ];

  for (const tc of cases) {
    const dir = tempDir(t);
    const out = path.join(dir, 'out');
    mkdirSync(out);
    for (const [k, v] of Object.entries(tc.files)) {
      writeFileSync(path.join(out, k), v);
    }
    const packed = run('bash', [PACK, 'upstream-watch', out]);
    assert.equal(packed.status, 0, `${tc.name}: ${packed.stderr}`);
    const archive = realpathSync(path.join(out, '.nix-result'));
    const oci = path.join(dir, 'oci');
    const extracted = path.join(dir, 'extracted');
    dockerArchiveToOci(archive, oci, { compress: true });
    const up = run('python3', ['-I', UNPACK, 'upstream-watch', oci, extracted]);
    assert.equal(up.status, 0, `${tc.name}: ${up.stderr}`);
    assert.deepEqual(
      readdirSync(extracted).sort(),
      Object.keys(tc.files).sort(),
    );
    for (const [k, v] of Object.entries(tc.files)) {
      assert.equal(readFileSync(path.join(extracted, k), 'utf8'), v);
    }
  }
});

test('pack-staged-artifacts rejects symlinks, missing files, and unexpected tarballs', (t) => {
  const dir = tempDir(t);
  const badSym = path.join(dir, 'sym');
  mkdirSync(badSym);
  writeFileSync(path.join(badSym, 'status'), 'current\n');
  writeFileSync(path.join(badSym, 'release'), '26.2\n');
  symlinkSync('/etc/passwd', path.join(badSym, 'ref'));
  assert.notEqual(run('bash', [PACK, 'upstream-watch', badSym]).status, 0);

  const badTgz = path.join(dir, 'tgz');
  mkdirSync(badTgz);
  writeFileSync(path.join(badTgz, 'go-tags'), 'go/rsv/v3.0.2\n');
  writeFileSync(path.join(badTgz, 'go-modules.bundle'), 'bundle');
  writeFileSync(path.join(badTgz, 'other-pkg-1.0.0.tgz'), 'tgz');
  assert.notEqual(run('bash', [PACK, 'release', badTgz]).status, 0);
});

test('unpack-staged-artifacts rejects tampered digests, links, traversal, duplicates, and unexpected entries', (t) => {
  // Tampered blob digest
  const dir = tempDir(t);
  const ociTamper = path.join(dir, 'oci-tamper');
  const layerPath = makeCustomOci(
    ociTamper,
    `
for name, data in [("status", b"current\\n"), ("release", b"26.2\\n"), ("ref", b"v26.2\\n")]:
    ti = tarfile.TarInfo(name)
    ti.size = len(data)
    tf.addfile(ti, io.BytesIO(data))
`,
  );
  writeFileSync(layerPath, Buffer.concat([readFileSync(layerPath), Buffer.from('x')]));
  const tamperRes = run('python3', [
    '-I',
    UNPACK,
    'upstream-watch',
    ociTamper,
    path.join(dir, 'out-tamper'),
  ]);
  assert.notEqual(tamperRes.status, 0);
  assert.match(tamperRes.stderr, /digest mismatch/);

  // Symlink
  const ociSym = path.join(dir, 'oci-sym');
  makeCustomOci(
    ociSym,
    `
ti = tarfile.TarInfo("status")
ti.type = tarfile.SYMTYPE
ti.linkname = "/etc/passwd"
tf.addfile(ti)
`,
  );
  assert.notEqual(
    run('python3', ['-I', UNPACK, 'upstream-watch', ociSym, path.join(dir, 'out-sym')])
      .status,
    0,
  );

  // Path traversal
  const ociTrav = path.join(dir, 'oci-trav');
  makeCustomOci(
    ociTrav,
    `
data = b"current\\n"
ti = tarfile.TarInfo("../status")
ti.size = len(data)
tf.addfile(ti, io.BytesIO(data))
`,
  );
  assert.notEqual(
    run('python3', ['-I', UNPACK, 'upstream-watch', ociTrav, path.join(dir, 'out-trav')])
      .status,
    0,
  );

  // Unexpected file
  const ociExtra = path.join(dir, 'oci-extra');
  makeCustomOci(
    ociExtra,
    `
for name, data in [("status", b"current\\n"), ("release", b"26.2\\n"), ("ref", b"v26.2\\n"), ("evil.sh", b"#!/bin/sh\\n")]:
    ti = tarfile.TarInfo(name)
    ti.size = len(data)
    tf.addfile(ti, io.BytesIO(data))
`,
  );
  assert.notEqual(
    run('python3', ['-I', UNPACK, 'upstream-watch', ociExtra, path.join(dir, 'out-extra')])
      .status,
    0,
  );

  // Missing required release file
  const ociMissing = path.join(dir, 'oci-missing');
  makeCustomOci(
    ociMissing,
    `
for name, data in [("go-tags", b"go/rsv/v3.0.2\\n"), ("go-modules.bundle", b"b")]:
    ti = tarfile.TarInfo(name)
    ti.size = len(data)
    tf.addfile(ti, io.BytesIO(data))
`,
  );
  assert.notEqual(
    run('python3', ['-I', UNPACK, 'release', ociMissing, path.join(dir, 'out-missing')])
      .status,
    0,
  );
});

test('fetch-staged-oci rejects cross-repository and untrusted STAGED_IMAGE values', (t) => {
  const dir = tempDir(t);
  const auth = path.join(dir, 'auth');
  mkdirSync(auth);
  writeFileSync(path.join(auth, 'config.json'), '{}');
  const digest = 'a'.repeat(64);
  const badRefs = [
    `registry.xlab.now/staging/other-repo/release@sha256:${digest}`,
    `registry.xlab.now/staging/ohip-sdk/upstream-watch@sha256:${digest}`,
    'registry.xlab.now/staging/ohip-sdk/release:latest',
    `evil.example/staging/ohip-sdk/release@sha256:${digest}`,
  ];
  for (const ref of badRefs) {
    const res = run('bash', [FETCH, 'release', ref, auth, path.join(dir, 'oci')]);
    assert.equal(res.status, 2, `expected exit 2 for ${ref}`);
  }
});

test('all Tekton pipelines bind zero PVCs and enforce step-level credential isolation', () => {
  const files = readdirSync(TEKTON_DIR).filter((f) => f.endsWith('.yaml'));
  assert.ok(files.length >= 5);
  for (const file of files) {
    const text = readFileSync(path.join(TEKTON_DIR, file), 'utf8');
    const nonComments = text
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
    assert.doesNotMatch(nonComments, /volumeClaimTemplate/, `${file} must not bind a PVC`);
    assert.doesNotMatch(nonComments, /persistentVolumeClaim/, `${file} must not bind a PVC`);
    assert.doesNotMatch(
      nonComments,
      /storageClassName:\s*['"]?(local-nvme|scratch-local)/,
      `${file} must not use local-nvme/scratch-local`,
    );
  }

  for (const [file, stage, nextStep] of [
    ['release.yaml', 'release', 'push-go-modules'],
    ['upstream-watch.yaml', 'upstream-watch', 'push-branch'],
  ]) {
    const text = readFileSync(path.join(TEKTON_DIR, file), 'utf8');
    assert.match(text, new RegExp(`STAGE_NAME,\\s*value:\\s*${stage}`));
    assert.match(text, /secretName:\s*registry-staging/);
    const unpackStart = text.indexOf('- name: unpack-artifacts');
    const nextStart = text.indexOf(`- name: ${nextStep}`);
    assert.ok(unpackStart > 0 && nextStart > unpackStart, `${file} step ordering`);
    const unpackBlock = text.slice(unpackStart, nextStart);
    assert.doesNotMatch(
      unpackBlock,
      /workspaces:/,
      `${file} unpack-artifacts must hold zero credential workspaces`,
    );
  }
});
