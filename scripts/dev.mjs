import { spawn } from 'node:child_process';

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
}

const args = process.argv.slice(2).filter(value => value !== '--strictPort');
const hostOption = args.indexOf('--host');
if (hostOption !== -1) args[hostOption] = '--ip';

const buildCode = await run(process.execPath, ['scripts/build.mjs']);
if (buildCode) process.exit(buildCode);
const migrationCode = await run('wrangler', ['d1', 'migrations', 'apply', 'DB', '--local']);
if (migrationCode) process.exit(migrationCode);
process.exitCode = await run('wrangler', ['dev', ...args]);
