import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const scope = (process.env.OHIP_VALIDATE_SCOPE || 'full').trim() || 'full';

function runNpm(scriptName, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(npmCmd, ['run', scriptName], {
      cwd: root,
      env: { ...process.env, ...extraEnv },
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`npm run ${scriptName} exited with code ${code}`));
    });
  });
}

if (!['full', 'ts', 'go'].includes(scope)) {
  throw new Error(`Unsupported OHIP_VALIDATE_SCOPE="${scope}". Expected full, ts, or go.`);
}

await runNpm('clean');
await runNpm('specs:validate');

if (scope === 'ts') {
  await runNpm('generate', { OHIP_GENERATORS: 'typescript-fetch' });
  await runNpm('compile');
  await Promise.all([
    runNpm('test', { OHIP_GENERATORS: '', OHIP_SPECS: '' }),
    runNpm('pack:check'),
  ]);
} else if (scope === 'go') {
  await runNpm('generate', { OHIP_GENERATORS: 'go' });
  await Promise.all([
    runNpm('test:go'),
    runNpm('test:ci', { OHIP_GENERATORS: '', OHIP_SPECS: '' }),
  ]);
} else {
  await runNpm('generate');

  // After generation, Go module validation only reads go/, while TypeScript
  // compilation/testing/packing only touch src/typescript-fetch and dist/.
  await Promise.all([
    runNpm('test:go'),
    (async () => {
      await runNpm('compile');
      await Promise.all([
        runNpm('test', { OHIP_GENERATORS: '', OHIP_SPECS: '' }),
        runNpm('pack:check'),
      ]);
    })(),
  ]);
}
