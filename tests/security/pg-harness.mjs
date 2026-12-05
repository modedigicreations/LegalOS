// Portable throwaway Postgres cluster for the security suites.
// Finds initdb/pg_ctl via LEGALOS_PG_BIN, `pg_config --bindir`, Homebrew or
// Debian paths, and drops to the `postgres` OS user when running as root
// (initdb refuses to run as root).
import { execFileSync } from 'node:child_process';
import { chmodSync, chownSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function findPgBinDir() {
  const candidates = [];
  if (process.env.LEGALOS_PG_BIN) candidates.push(process.env.LEGALOS_PG_BIN);
  try {
    candidates.push(execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim());
  } catch {
    // pg_config not on PATH
  }
  candidates.push('/opt/homebrew/bin', '/usr/local/bin');
  try {
    const versions = readdirSync('/usr/lib/postgresql').sort((a, b) => Number(b) - Number(a));
    for (const v of versions) candidates.push(`/usr/lib/postgresql/${v}/bin`);
  } catch {
    // not Debian-style
  }
  candidates.push('/usr/bin');
  for (const dir of candidates) {
    if (dir && existsSync(path.join(dir, 'initdb')) && existsSync(path.join(dir, 'pg_ctl'))) {
      return dir;
    }
  }
  throw new Error(
    'Could not find initdb/pg_ctl. Install PostgreSQL 15+ or set LEGALOS_PG_BIN to its bin directory.',
  );
}

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

function pgUserIds() {
  const uid = Number(execFileSync('id', ['-u', 'postgres'], { encoding: 'utf8' }).trim());
  const gid = Number(execFileSync('id', ['-g', 'postgres'], { encoding: 'utf8' }).trim());
  return { uid, gid };
}

function run(bin, args) {
  if (!isRoot) return execFileSync(bin, args, { stdio: 'pipe' });
  const { uid, gid } = pgUserIds();
  return execFileSync(bin, args, { stdio: 'pipe', uid, gid, cwd: os.tmpdir() });
}

export function startTestCluster({ tmpRoot, port }) {
  const binDir = findPgBinDir();
  const dataDir = path.join(tmpRoot, 'pgdata');
  const socketDir = path.join(tmpRoot, 'pgsock');
  mkdirSync(socketDir, { recursive: true });
  if (isRoot) {
    const { uid, gid } = pgUserIds();
    chmodSync(tmpRoot, 0o755);
    chownSync(socketDir, uid, gid);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    chownSync(dataDir, uid, gid);
  }
  run(path.join(binDir, 'initdb'), [
    '-D', dataDir, '-U', 'postgres', '-A', 'trust', '--no-locale', '--encoding=UTF8',
  ]);
  run(path.join(binDir, 'pg_ctl'), [
    '-D', dataDir,
    '-l', path.join(socketDir, 'postgres.log'),
    '-o', `-F -k ${socketDir} -h 127.0.0.1 -p ${port}`,
    '-w', 'start',
  ]);
  return {
    stop() {
      try {
        run(path.join(binDir, 'pg_ctl'), ['-D', dataDir, '-m', 'immediate', 'stop']);
      } catch {
        // ignore shutdown errors
      }
    },
  };
}
