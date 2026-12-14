import { access, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyGoCustomizations } from './copy-go-customizations.mjs';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const MAX_DEFAULT_THREADS = 8;

export function parseKeyValueMap(value) {
  if (!value) return undefined;
  if (typeof value === 'object') return value;
  const out = {};
  for (const pair of String(value).split(',')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    if (eq === -1) out[pair.trim()] = '';
    else out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return out;
}

export function resolvePlaceholders(value, name) {
  if (typeof value === 'string') return value.replaceAll('#{name}', name);
  if (Array.isArray(value)) return value.map((item) => resolvePlaceholders(item, name));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolvePlaceholders(v, name);
    return out;
  }
  return value;
}

export function resolveThreads(
  envValue = process.env.OHIP_GENERATE_THREADS,
  availableCpus = os.availableParallelism(),
) {
  const parsed = Number.parseInt(String(envValue ?? '').trim(), 10);
  const requested = Number.isInteger(parsed) && parsed > 0 ? parsed : availableCpus;
  return Math.max(1, Math.min(requested, MAX_DEFAULT_THREADS));
}

export function parseCsvFilter(envValue) {
  if (!envValue) return null;
  const items = String(envValue)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : null;
}

/**
 * Plan batch invocations for OpenAPI Generator 7.1.0 with a strict concurrency
 * bound (`<= maxConcurrency`).
 *
 * OpenAPI Generator 7.1.0's GenerateBatch.java#L112-L116 ignores `--threads`
 * whenever `threads >= Thread.activeCount()` (which is always true for any
 * `threads >= 1` in a standard main thread group) and instead creates a pool
 * of `2 * Runtime.getRuntime().availableProcessors()` threads.
 *
 * To enforce `effectiveConcurrency <= maxConcurrency` without paying 10-20x
 * cold JVM startup penalties:
 * - For `maxConcurrency >= 2`: run a single warm JVM with
 *   `-XX:ActiveProcessorCount=floor(maxConcurrency / 2)`, so
 *   `2 * availableProcessors() <= maxConcurrency` (e.g. 8 -> 4 -> 8 threads,
 *   4 -> 2 -> 4 threads, 2 -> 1 -> 2 threads) regardless of host CPU count.
 * - For `maxConcurrency === 1`: `ActiveProcessorCount` cannot go below 1
 *   (`2 * 1 = 2`), so dispatch 1 config per invocation to guarantee strictly
 *   serial execution.
 *
 * Configs are ordered largest spec first (LPT) to avoid tail stragglers.
 */
export function planBatchInvocations(entries, maxConcurrency) {
  const limit = Math.max(1, maxConcurrency);
  const sorted = [...entries].sort((a, b) => {
    const sizeDiff = (b.specSize ?? 0) - (a.specSize ?? 0);
    if (sizeDiff !== 0) return sizeDiff;
    return a.configFile.localeCompare(b.configFile);
  });

  if (limit === 1) {
    return {
      activeProcessorCount: 1,
      batches: sorted.map((entry) => [entry.configFile]),
    };
  }

  return {
    activeProcessorCount: Math.max(1, Math.floor(limit / 2)),
    batches: [sorted.map((entry) => entry.configFile)],
  };
}

export function buildBatchJavaArgs({
  javaOpts,
  jarPath,
  threads,
  activeProcessorCount,
  configFiles,
}) {
  const parsedOpts = Array.isArray(javaOpts)
    ? javaOpts
    : String(javaOpts || '-Xmx4g')
        .split(/\s+/)
        .filter(Boolean);
  const effectiveCpus = activeProcessorCount ?? Math.max(1, Math.floor(Math.max(1, threads) / 2));
  // Place -XX:ActiveProcessorCount AFTER caller JAVA_OPTS so HotSpot always
  // honors our concurrency bound (rightmost flag wins).
  return [
    ...parsedOpts,
    `-XX:ActiveProcessorCount=${effectiveCpus}`,
    '-jar',
    jarPath,
    'batch',
    '--fail-fast',
    '--threads',
    String(threads),
    '--',
    ...configFiles,
  ];
}

async function resolveGlob(root, globPattern) {
  const normalized = globPattern.replace(/^\.\//, '');
  const dir = path.join(root, path.dirname(normalized));
  const pattern = path.basename(normalized);
  const regex = new RegExp(
    `^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`,
  );
  const entries = (await readdir(dir)).filter((entry) => regex.test(entry)).sort();
  return entries.map((entry) => path.join(dir, entry));
}

export function jarMatchesVersion(jarFilePath, version) {
  const base = path.basename(jarFilePath);
  return base === `${version}.jar` || base.endsWith(`-${version}.jar`);
}

export async function resolveJarPath({
  root = defaultRoot,
  version,
  envJar = process.env.OHIP_OPENAPI_GENERATOR_JAR,
  cliExecutable = path.join(
    root,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'openapi-generator-cli.cmd' : 'openapi-generator-cli',
  ),
  spawnFn = spawn,
} = {}) {
  if (envJar) {
    try {
      await access(envJar);
      if (jarMatchesVersion(envJar, version)) {
        return envJar;
      }
      console.warn(
        `OHIP_OPENAPI_GENERATOR_JAR (${envJar}) does not match configured generator version ${version}; falling back to openapi-generator-cli cache.`,
      );
    } catch {
      console.warn(
        `OHIP_OPENAPI_GENERATOR_JAR (${envJar}) is not accessible; falling back to openapi-generator-cli cache.`,
      );
    }
  }

  const cachedJar = path.join(
    root,
    'node_modules',
    '@openapitools',
    'openapi-generator-cli',
    'versions',
    `${version}.jar`,
  );
  try {
    await access(cachedJar);
    return cachedJar;
  } catch {
    // Let openapi-generator-cli download and cache the configured version jar.
  }

  const code = await new Promise((resolve, reject) => {
    const child = spawnFn(cliExecutable, ['version'], {
      cwd: root,
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('close', resolve);
  });
  if (code !== 0) {
    throw new Error(`Failed to ensure OpenAPI Generator ${version} jar`);
  }
  return cachedJar;
}

export async function generate({
  root = defaultRoot,
  env = process.env,
  logPath = path.join(root, 'build.log'),
  javaExecutable = 'java',
  spawnFn = spawn,
  runGoCustomizations = true,
  availableCpus = os.availableParallelism(),
} = {}) {
  const config = JSON.parse(await readFile(path.join(root, 'openapitools.json'), 'utf8'));
  const cliConfig = config['generator-cli'];
  const version = cliConfig.version;

  const requestedGenerators = parseCsvFilter(env.OHIP_GENERATORS);
  const allGeneratorKeys = Object.keys(cliConfig.generators);
  const selectedGenerators = requestedGenerators ?? allGeneratorKeys;
  for (const key of selectedGenerators) {
    if (!Object.hasOwn(cliConfig.generators, key)) {
      throw new Error(
        `Unknown generator "${key}" in OHIP_GENERATORS. Available: ${allGeneratorKeys.join(', ')}`,
      );
    }
  }

  const requestedSpecs = parseCsvFilter(env.OHIP_SPECS);
  const specFilter = requestedSpecs ? new Set(requestedSpecs) : null;

  const jarPath = await resolveJarPath({
    root,
    version,
    envJar: env.OHIP_OPENAPI_GENERATOR_JAR,
    spawnFn,
  });

  const threads = resolveThreads(env.OHIP_GENERATE_THREADS, availableCpus);
  const batchDir = await mkdtemp(path.join(os.tmpdir(), 'ohip-sdk-batch-'));
  const batchEntries = [];

  try {
    const matchedSpecs = new Set();
    for (const key of selectedGenerators) {
      const gen = cliConfig.generators[key];
      const specs = await resolveGlob(root, gen.glob);
      if (specs.length === 0) {
        throw new Error(`Generator ${key} matched no specifications for glob ${gen.glob}`);
      }
      for (const specPath of specs) {
        const name = path.basename(specPath, path.extname(specPath));
        if (specFilter && !specFilter.has(name)) continue;
        matchedSpecs.add(name);
        const specSize = (await stat(specPath)).size;
        const batchConfig = {
          generatorName: gen.generatorName,
          inputSpec: specPath,
          outputDir: path.resolve(root, resolvePlaceholders(gen.output, name)),
        };
        if (gen.templateDir) {
          batchConfig.templateDir = path.resolve(
            root,
            resolvePlaceholders(gen.templateDir, name),
          );
        }
        if (gen.gitRepoId) batchConfig.gitRepoId = resolvePlaceholders(gen.gitRepoId, name);
        if (gen.gitUserId) batchConfig.gitUserId = resolvePlaceholders(gen.gitUserId, name);
        if (gen.skipOperationExample !== undefined) {
          batchConfig.skipOperationExample = gen.skipOperationExample;
        }
        if (gen.globalProperty) {
          batchConfig.globalProperties = parseKeyValueMap(
            resolvePlaceholders(gen.globalProperty, name),
          );
        }
        if (gen.typeMappings) {
          batchConfig.typeMappings = parseKeyValueMap(
            resolvePlaceholders(gen.typeMappings, name),
          );
        }
        if (gen.additionalProperties) {
          batchConfig.additionalProperties = resolvePlaceholders(
            gen.additionalProperties,
            name,
          );
        }
        const cfgFile = path.join(batchDir, `${key}-${name}.json`);
        await writeFile(cfgFile, JSON.stringify(batchConfig, null, 2));
        batchEntries.push({ configFile: cfgFile, specSize });
      }
    }

    if (specFilter) {
      const missing = [...specFilter].filter((name) => !matchedSpecs.has(name));
      if (missing.length > 0) {
        throw new Error(`OHIP_SPECS matched no specifications for: ${missing.join(', ')}`);
      }
    }
    if (batchEntries.length === 0) {
      throw new Error('No OpenAPI specifications selected for generation.');
    }

    const { activeProcessorCount, batches } = planBatchInvocations(batchEntries, threads);
    const javaOpts = (env.JAVA_OPTS || '-Xmx4g').split(/\s+/).filter(Boolean);
    const log = await open(logPath, 'w');
    let exitCode = 0;

    try {
      for (let idx = 0; idx < batches.length; idx += 1) {
        const chunk = batches[idx];
        await log.write(
          `=== OpenAPI Generator batch ${idx + 1}/${batches.length} (${chunk.length} configs, max threads=${threads}, ActiveProcessorCount=${activeProcessorCount}) ===\n`,
        );
        const args = buildBatchJavaArgs({
          javaOpts,
          jarPath,
          threads: Math.min(threads, chunk.length),
          activeProcessorCount,
          configFiles: chunk,
        });
        exitCode = await new Promise((resolve, reject) => {
          const child = spawnFn(javaExecutable, args, {
            cwd: root,
            env,
            stdio: ['ignore', log.fd, log.fd],
          });
          child.on('error', reject);
          child.on('close', resolve);
        });
        if (exitCode !== 0) break;
      }
    } finally {
      await log.close();
    }

    const output = await readFile(logPath, 'utf8');
    if (exitCode !== 0) {
      const lines = output.trimEnd().split('\n');
      console.error(lines.slice(-100).join('\n'));
      throw new Error(`OpenAPI generation failed; see ${logPath}`);
    }

    const parserFailures = output
      .split('\n')
      .filter((line) =>
        /Exception while parsing:|JsonParseException|JsonMappingException/.test(line),
      );
    if (parserFailures.length > 0) {
      console.error(parserFailures.join('\n'));
      throw new Error(`OpenAPI Generator reported schema parser failures; see ${logPath}`);
    }
  } finally {
    await rm(batchDir, { force: true, recursive: true });
  }

  if (runGoCustomizations && selectedGenerators.includes('go')) {
    await applyGoCustomizations({ root, requireOAuth: !specFilter });
  }

  const targetSummary = selectedGenerators.join(' and ');
  console.log(
    `Generated ${targetSummary} clients (${batchEntries.length} configs, max concurrency=${threads}). Full output: ${logPath}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await generate();
}
