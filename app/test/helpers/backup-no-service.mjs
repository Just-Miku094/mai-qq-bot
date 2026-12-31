// The backup CLI fixture cannot execute any service manager.
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const run = cp.spawnSync;
cp.spawnSync = (file, args, opts) => {
  if (file === 'systemctl') return { status: 0, stdout: 'not-found', stderr: '' };
  if (!['du', 'tar'].includes(file)) throw Error('unexpected fixture command');
  return run(file, args, opts);
};
syncBuiltinESMExports();
