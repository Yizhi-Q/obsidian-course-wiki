import obsidianmd from "eslint-plugin-obsidianmd";

export default [
  { ignores: ["dist/**"] },
  ...obsidianmd.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ["eslint.config.mjs", "manifest.json"] },
        extraFileExtensions: [".json"],
      },
    },
  },
  {
    files: ["src/node/**/*.ts", "src/mcp/stdio.ts", "src/mcp/http.ts"],
    // The standalone CLI runs on Node. The plugin loads the HTTP server only on desktop.
    rules: { "obsidianmd/no-nodejs-modules": "off" },
  },
  {
    files: ["src/obsidian/vault-store.ts"],
    // Transaction rollback removes only the newly created output file.
    rules: { "obsidianmd/prefer-file-manager-trash-file": "off" },
  },
];
