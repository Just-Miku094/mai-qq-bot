// Spawned only by the background monitor. This process never writes a report itself.
import { scanDatabaseHealth } from '../core/database-health.js';

if (process.send && process.argv[2]) {
  try {
    process.send(scanDatabaseHealth(process.argv[2]));
  } catch {
    process.exitCode = 1;
  }
}
