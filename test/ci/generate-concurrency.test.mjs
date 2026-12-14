import assert from 'node:assert/strict';
import { accessSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildBatchJavaArgs,
  generate,
  jarMatchesVersion,
  planBatchInvocations,
  resolveJarPath,
  resolveThreads,
} from '../../scripts/generate.mjs';
import { run, tempDir } from './helpers.mjs';

test('resolveThreads caps default at 8 on high-core hosts and honors low OHIP_GENERATE_THREADS', () => {
  assert.equal(resolveThreads(undefined, 32), 8);
  assert.equal(resolveThreads('', 64), 8);
  assert.equal(resolveThreads(undefined, 4), 4);
  assert.equal(resolveThreads('2', 32), 2);
  assert.equal(resolveThreads('1', 32), 1);
  assert.equal(resolveThreads('16', 32), 8);
  assert.equal(resolveThreads('0', 16), 8);
  assert.equal(resolveThreads('invalid', 16), 8);
});

test('planBatchInvocations bounds ActiveProcessorCount for >=2 threads and serializes for 1 thread', () => {
  const entries = [
    { configFile: 'small-a.json', specSize: 100 },
    { configFile: 'huge.json', specSize: 5000 },
    { configFile: 'med.json', specSize: 1000 },
    { configFile: 'large.json', specSize: 3000 },
  ];

  const eight = planBatchInvocations(entries, 8);
  assert.equal(eight.activeProcessorCount, 4);
  assert.equal(eight.activeProcessorCount * 2, 8);
  assert.deepEqual(eight.batches, [
    ['huge.json', 'large.json', 'med.json', 'small-a.json'],
  ]);

  const three = planBatchInvocations(entries, 3);
  assert.equal(three.activeProcessorCount, 1);
  assert.ok(three.activeProcessorCount * 2 <= 3);
  assert.equal(three.batches.length, 1);

  const two = planBatchInvocations(entries, 2);
  assert.equal(two.activeProcessorCount, 1);
  assert.equal(two.activeProcessorCount * 2, 2);
  assert.equal(two.batches.length, 1);

  const one = planBatchInvocations(entries, 1);
  assert.equal(one.activeProcessorCount, 1);
  assert.deepEqual(one.batches, [
    ['huge.json'],
    ['large.json'],
    ['med.json'],
    ['small-a.json'],
  ]);
});

test('buildBatchJavaArgs places -XX:ActiveProcessorCount after caller JAVA_OPTS so HotSpot enforces the bound', () => {
  const args = buildBatchJavaArgs({
    javaOpts: '-Xmx2g -XX:ActiveProcessorCount=16',
    jarPath: '/nix/store/fake-7.1.0.jar',
    threads: 2,
    activeProcessorCount: 1,
    configFiles: ['a.json', 'b.json'],
  });
  const apcFlags = args.filter((arg) => arg.startsWith('-XX:ActiveProcessorCount='));
  assert.deepEqual(apcFlags, ['-XX:ActiveProcessorCount=16', '-XX:ActiveProcessorCount=1']);
  assert.equal(args.indexOf('-XX:ActiveProcessorCount=1') > args.indexOf('-XX:ActiveProcessorCount=16'), true);
  assert.ok(args.includes('--fail-fast'));
  assert.deepEqual(args.slice(-3), ['--', 'a.json', 'b.json']);
});

test('resolveJarPath prefers matching OHIP_OPENAPI_GENERATOR_JAR and ignores version mismatch', async (t) => {
  const dir = tempDir(t);
  const matchingJar = path.join(dir, 'abc123-openapi-generator-cli-7.1.0.jar');
  const mismatchedJar = path.join(dir, 'abc123-openapi-generator-cli-7.0.0.jar');
  const fallbackJar = path.join(
    dir,
    'node_modules',
    '@openapitools',
    'openapi-generator-cli',
    'versions',
    '7.1.0.jar',
  );
  mkdirSync(path.dirname(fallbackJar), { recursive: true });
  writeFileSync(matchingJar, 'jar');
  writeFileSync(mismatchedJar, 'jar');
  writeFileSync(fallbackJar, 'jar');

  assert.equal(jarMatchesVersion(matchingJar, '7.1.0'), true);
  assert.equal(jarMatchesVersion(mismatchedJar, '7.1.0'), false);

  assert.equal(
    await resolveJarPath({ root: dir, version: '7.1.0', envJar: matchingJar }),
    matchingJar,
  );
  assert.equal(
    await resolveJarPath({ root: dir, version: '7.1.0', envJar: mismatchedJar }),
    fallbackJar,
  );
});

function createSyntheticWorkspace(t, specCount) {
  const work = tempDir(t);
  const specsDir = path.join(work, 'specs');
  mkdirSync(specsDir, { recursive: true });

  const minimalSpec = (idx) =>
    JSON.stringify({
      openapi: '3.0.3',
      info: { title: `Test API ${idx}`, version: '1.0.0' },
      paths: {
        [`/ping${idx}`]: {
          get: {
            operationId: `ping${idx}`,
            responses: {
              200: {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
                  },
                },
              },
            },
          },
        },
      },
    });

  for (let i = 1; i <= specCount; i += 1) {
    writeFileSync(path.join(specsDir, `svc${i}.json`), minimalSpec(i));
  }

  writeFileSync(
    path.join(work, 'openapitools.json'),
    JSON.stringify(
      {
        'generator-cli': {
          version: '7.1.0',
          generators: {
            'typescript-fetch': {
              generatorName: 'typescript-fetch',
              output: './src/typescript-fetch/#{name}',
              glob: './specs/*.json',
              skipOperationExample: true,
            },
          },
        },
      },
      null,
      2,
    ),
  );
  return work;
}

test('effective generator concurrency stays <= OHIP_GENERATE_THREADS when visible CPUs > 8 (stubbed 7.1.0 JVM)', async (t) => {
  const work = createSyntheticWorkspace(t, 7);
  const fakeJar = path.join(work, 'openapi-generator-cli-7.1.0.jar');
  writeFileSync(fakeJar, 'fake-jar');
  const metricsPath = path.join(work, 'metrics.jsonl');

  // Stub `java` reproducing OpenJDK HotSpot's rightmost -XX:ActiveProcessorCount
  // semantics and OpenAPI Generator 7.1.0's GenerateBatch.java#L112-L116 bug
  // (ignoring --threads >= 1 and sizing the pool to 2 * availableProcessors()).
  const stubJava = path.join(work, 'fake-java.mjs');
  writeFileSync(
    stubJava,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const dashDash = args.indexOf('--');
const configs = dashDash === -1 ? [] : args.slice(dashDash + 1);
let availableProcessors = Number(process.env.FAKE_VISIBLE_CPUS || '32');
for (const arg of args) {
  if (arg.startsWith('-XX:ActiveProcessorCount=')) {
    availableProcessors = Number(arg.slice('-XX:ActiveProcessorCount='.length));
  }
}
const poolSize = availableProcessors * 2;
let active = 0;
let peak = 0;
let cursor = 0;
async function worker() {
  while (true) {
    const idx = cursor++;
    if (idx >= configs.length) return;
    active += 1;
    if (active > peak) peak = active;
    JSON.parse(readFileSync(configs[idx], 'utf8'));
    await new Promise((r) => setTimeout(r, 20));
    active -= 1;
  }
}
await Promise.all(Array.from({ length: Math.min(poolSize, configs.length) }, () => worker()));
appendFileSync(
  process.env.METRICS_PATH,
  JSON.stringify({ batchSize: configs.length, poolSize, peak }) + '\\n',
);
console.log(\`Batch generation using up to \${poolSize} threads. Processed \${configs.length} configs.\`);
`,
    { mode: 0o755 },
  );

  for (const [label, envThreads, expectedMax] of [
    ['default on 32 CPUs', '', 8],
    ['explicit low=2 on 32 CPUs', '2', 2],
    ['explicit low=1 on 32 CPUs', '1', 1],
  ]) {
    writeFileSync(metricsPath, '');
    await generate({
      root: work,
      javaExecutable: stubJava,
      runGoCustomizations: false,
      availableCpus: 32,
      env: {
        ...process.env,
        OHIP_GENERATORS: '',
        OHIP_SPECS: '',
        OHIP_OPENAPI_GENERATOR_JAR: fakeJar,
        OHIP_GENERATE_THREADS: envThreads,
        JAVA_OPTS: '-Xmx512m -XX:ActiveProcessorCount=32',
        FAKE_VISIBLE_CPUS: '32',
        METRICS_PATH: metricsPath,
      },
    });

    const records = readFileSync(metricsPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const totalProcessed = records.reduce((sum, rec) => sum + rec.batchSize, 0);
    const observedPeak = Math.max(...records.map((rec) => rec.peak));

    assert.equal(totalProcessed, 7, `${label}: every spec must be generated`);
    assert.ok(
      observedPeak <= expectedMax,
      `${label}: observed peak concurrency ${observedPeak} exceeded ${expectedMax}`,
    );
  }
});

test('real OpenAPI Generator 7.1.0 enforces effective concurrency <= OHIP_GENERATE_THREADS with >8 visible CPUs', async (t) => {
  const jar = process.env.OHIP_OPENAPI_GENERATOR_JAR;
  const javaCheck = run('java', ['-version']);
  if (!jar || javaCheck.status !== 0) {
    t.skip('requires java and OHIP_OPENAPI_GENERATOR_JAR (run inside nix develop)');
    return;
  }
  try {
    accessSync(jar);
  } catch {
    t.skip(`OHIP_OPENAPI_GENERATOR_JAR not accessible at ${jar}`);
    return;
  }

  // 1. Explicit low OHIP_GENERATE_THREADS=2 while host/JAVA_OPTS exposes 16 CPUs (>8).
  const workLow = createSyntheticWorkspace(t, 5);
  const logLow = path.join(workLow, 'build.log');
  await generate({
    root: workLow,
    logPath: logLow,
    runGoCustomizations: false,
    availableCpus: 16,
    env: {
      ...process.env,
      OHIP_GENERATORS: '',
      OHIP_SPECS: '',
      OHIP_OPENAPI_GENERATOR_JAR: jar,
      OHIP_GENERATE_THREADS: '2',
      JAVA_OPTS: '-Xmx1g -XX:ActiveProcessorCount=16',
    },
  });
  const lowOutput = readFileSync(logLow, 'utf8');
  assert.match(lowOutput, /Batch generation using up to 2 threads\./);
  const lowThreadIds = [...lowOutput.matchAll(/\[pool-\d+-thread-(\d+)\]/g)].map((m) =>
    Number(m[1]),
  );
  assert.ok(lowThreadIds.length > 0, 'expected OpenAPI Generator worker thread log lines');
  assert.ok(
    Math.max(...lowThreadIds) <= 2,
    `expected at most 2 active generator threads, saw thread-${Math.max(...lowThreadIds)}`,
  );

  // 2. Default on a 32-CPU host stays capped at 8 threads (never 2 * 32 = 64).
  const workDefault = createSyntheticWorkspace(t, 4);
  const logDefault = path.join(workDefault, 'build.log');
  await generate({
    root: workDefault,
    logPath: logDefault,
    runGoCustomizations: false,
    availableCpus: 32,
    env: {
      ...process.env,
      OHIP_GENERATORS: '',
      OHIP_SPECS: '',
      OHIP_OPENAPI_GENERATOR_JAR: jar,
      OHIP_GENERATE_THREADS: '',
      JAVA_OPTS: '-Xmx1g -XX:ActiveProcessorCount=32',
    },
  });
  const defaultOutput = readFileSync(logDefault, 'utf8');
  assert.match(defaultOutput, /Batch generation using up to 8 threads\./);

  // 3. OHIP_GENERATE_THREADS=1 dispatches 1 config per batch invocation (strictly serial).
  const workSerial = createSyntheticWorkspace(t, 2);
  const logSerial = path.join(workSerial, 'build.log');
  await generate({
    root: workSerial,
    logPath: logSerial,
    runGoCustomizations: false,
    availableCpus: 16,
    env: {
      ...process.env,
      OHIP_GENERATORS: '',
      OHIP_SPECS: '',
      OHIP_OPENAPI_GENERATOR_JAR: jar,
      OHIP_GENERATE_THREADS: '1',
      JAVA_OPTS: '-Xmx1g -XX:ActiveProcessorCount=16',
    },
  });
  const serialOutput = readFileSync(logSerial, 'utf8');
  const serialHeaders = [...serialOutput.matchAll(/batch \d+\/\d+ \((\d+) configs/g)].map((m) =>
    Number(m[1]),
  );
  assert.deepEqual(serialHeaders, [1, 1]);
});
