import { execFile } from "node:child_process";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/**
 * The package as npm would publish it, unpacked in a temporary folder with its runtime dependencies. The checkout
 * itself does not load in a test server: Chord takes the Pi Roam in the plugin's own node_modules for the plugin's files.
 */
export async function packedPackage(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-openshell-packed-")));
  const { stdout } = await run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", dir], { cwd: ROOT });
  const packed = JSON.parse(stdout) as Array<{ filename: string }> | Record<string, { filename: string }>;
  const { filename } = Object.values(packed)[0]!;
  await run("tar", ["-xzf", join(dir, filename), "-C", dir]);
  const folder = join(dir, "package");
  await run("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: folder });
  return folder;
}
