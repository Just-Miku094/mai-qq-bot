// Only the isolated restore verifier starts this subprocess. Return a bounded
// result, never SQLite diagnostics, file names, or entries from the backup.
import { verifyBackupDatabases } from '../core/backup-verify.js';

try {
  const { ok, count, code } = verifyBackupDatabases(process.env.QQ_AGENT_DATA_DIR, { workDir: process.cwd() });
  const reason = ['schema', 'legacy', 'timeout', 'space'].includes(code) ? code : 'database';
  process.stdout.write(JSON.stringify(ok ? { ok, count } : { ok: false, code: reason }));
} catch {
  process.exitCode = 1;
}
