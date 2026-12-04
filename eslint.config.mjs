import obsidianmd from "eslint-plugin-obsidianmd";

export default [
  { ignores: ["dist/**"] },
  ...obsidianmd.configs.recommended,
  {
    files: ["**/*.{ts,mts,mjs}"],
    rules: { "@typescript-eslint/no-require-imports": "error" },
  },
  {
    files: ["cli/**/*.mts"],
    rules: { "obsidianmd/no-nodejs-modules": ["error", { isDesktopOnly: true }] },
  },
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ["eslint.config.mjs", "manifest.json"] },
        extraFileExtensions: [".json"],
      },
    },
  },
];
