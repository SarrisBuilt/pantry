import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Read env files from the project root, most important first; a missing file is
 * fine. The first value found wins, and anything the shell or container already
 * set wins over every file.
 * @param {...string} files
 */
export function loadEnv(...files) {
  for (const file of files) {
    try {
      process.loadEnvFile(path.join(ROOT, file));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
}
