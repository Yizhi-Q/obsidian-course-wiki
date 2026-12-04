import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { vault: { type: "string" } } });
const targetVault = values.vault ?? process.env.OBSIDIAN_VAULT;
if (!targetVault) {
  process.stderr.write('Usage: npm run deploy:vault -- --vault "/path/to/Vault" (or set OBSIDIAN_VAULT)\n');
  process.exit(1);
}
const root = await realpath(targetVault);
let target = root;
for (const [index, segment] of [".obsidian", "plugins", "course-wiki"].entries()) {
  target = join(target, segment);
  if (index > 0) await mkdir(target).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  const info = await lstat(target);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Unsafe plugin directory: ${target}`);
}
for (const file of ["manifest.json", "main.js", "styles.css"]) {
  const temporary = join(target, `.${file}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, await readFile(new URL(`../dist/${file}`, import.meta.url)), { flag: "wx" });
    await rename(temporary, join(target, file));
  } finally {
    await unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
  }
}
console.log(`Deployed manifest.json, main.js and styles.css to ${target}`);
