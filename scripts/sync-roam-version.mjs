/** Gives roam/plugin.json the version of package.json: Pi Roam's `plugin check` requires them to be one. */

import { readFile, writeFile } from "node:fs/promises";

const manifest = new URL("../roam/plugin.json", import.meta.url);
const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const text = await readFile(manifest, "utf8");
const synced = text.replace(/("version":\s*)"[^"]*"/, `$1"${version}"`);
if (synced !== text) await writeFile(manifest, synced);
