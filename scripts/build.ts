import { createRequire, isBuiltin } from "node:module";
import { chmod, cp, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const dist = new URL("../dist/", import.meta.url);
const project = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const license = (await Promise.all([
  readFile(new URL("../NOTICE", import.meta.url), "utf8"),
  readFile(new URL("../LICENSE", import.meta.url), "utf8"),
  readFile(join(dirname(require.resolve("yaml/package.json")), "LICENSE"), "utf8"),
  readFile(join(dirname(require.resolve("@noble/hashes/sha2")), "LICENSE"), "utf8"),
])).map(contents => contents.trim()).join("\n\n");
const licenseBanner = `/*!\n${license}\n*/`;
const pluginImports = new Set(["obsidian", "node:crypto", "node:http", "node:timers"]);
await mkdir(dist, { recursive: true });
const entries = [
  { source: "src/obsidian/main.ts", output: "main.js", format: "cjs", platform: "browser", target: "es2020", external: ["obsidian", "node:*"] },
  { source: "cli/stdio.mts", output: "course-wiki-mcp.mjs", format: "esm", platform: "node", target: "node20", external: [] },
] as const;

await Promise.all([
  ...entries.map(async entry => {
    const result = await build({
      absWorkingDir: project,
      entryPoints: [fileURLToPath(new URL(`../${entry.source}`, import.meta.url))],
      outfile: fileURLToPath(new URL(entry.output, dist)),
      platform: entry.platform,
      target: entry.target,
      format: entry.format,
      // Obsidian's renderer resolves built-ins through its CommonJS loader.
      supported: entry.format === "cjs" ? { "dynamic-import": false } : undefined,
      bundle: true,
      banner: { js: entry.format === "esm"
        ? `#!/usr/bin/env node\n${licenseBanner}\nimport { createRequire } from "node:module"; const require = createRequire(import.meta.url);`
        : licenseBanner },
      external: [...entry.external],
      metafile: true,
    });
    if (entry.format === "cjs" && Object.keys(result.metafile.inputs).some(path => path.startsWith("cli/"))) {
      throw new Error("The Obsidian bundle must not include the standalone CLI");
    }
    for (const output of Object.values(result.metafile.outputs)) {
      for (const reference of output.imports) {
        const allowed = entry.format === "cjs" ? pluginImports.has(reference.path) : isBuiltin(reference.path);
        if (reference.external && !allowed) {
          throw new Error(`Unexpected runtime dependency: ${reference.path}`);
        }
      }
    }
    if (entry.format === "esm") await chmod(new URL(entry.output, dist), 0o755);
  }),
  ...["manifest.json", "styles.css"].map(file => cp(new URL(`../${file}`, import.meta.url), new URL(file, dist))),
]);
