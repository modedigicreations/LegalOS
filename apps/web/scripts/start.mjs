// Runs `next start` and turns the SIGTERM Railway sends on every redeploy into
// a clean exit (code 0), so a routine redeploy is not reported as a crash.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const nextBin = path.join(path.dirname(require.resolve('next/package.json')), 'dist/bin/next');
const port = '3200'; // same fixed port the service has always used
const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const child = spawn(process.execPath, [nextBin, 'start', '-p', port, ...process.argv.slice(2)], { stdio: 'inherit', cwd: webDir });

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    console.log(`LegalOS web received ${signal}; shutting down.`);
    child.kill('SIGTERM');
    setTimeout(() => {
      child.kill('SIGKILL');
      process.exit(0);
    }, 10_000).unref();
  });
}

child.on('exit', (code, signal) => {
  if (stopping) process.exit(0);
  process.exit(code ?? (signal ? 1 : 0));
});
