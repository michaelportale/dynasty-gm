import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * Whether the module at `moduleUrl` is the script Node was started with.
 * `import.meta.main` answers the same question, but only from Node 24.2. On
 * an earlier 24 it is undefined, so a command guarded by it exits 0 having
 * done nothing.
 */
export function isEntry(moduleUrl: string): boolean {
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    return pathToFileURL(realpathSync(script)).href === moduleUrl;
  } catch {
    return false;
  }
}
