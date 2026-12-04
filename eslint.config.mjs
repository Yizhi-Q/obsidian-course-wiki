import obsidianmd from "eslint-plugin-obsidianmd";

export default [
  ...obsidianmd.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ["manifest.json"] },
        extraFileExtensions: [".json"],
      },
    },
  },
  {
    files: ["src/obsidian/settings.ts"],
    // Keep compatibility with Obsidian 1.8's imperative settings API.
    rules: { "obsidianmd/settings-tab/prefer-setting-definitions": "off" },
  },
  {
    files: ["src/obsidian/vault-store.ts"],
    // Transaction rollback removes only the newly created output file.
    rules: { "obsidianmd/prefer-file-manager-trash-file": "off" },
  },
];
