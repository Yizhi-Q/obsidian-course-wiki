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
];
