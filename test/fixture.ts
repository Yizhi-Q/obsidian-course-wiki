import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const lecture = "DEMO101/Week 10 - Vision.md";
export const lab = "DEMO101/Lab 10.md";
export const revision = "DEMO101/Exam Revision/Error Log.md";
export const map = "DEMO101/00 - DEMO101 Course Map.md";
export const original = [
  "---", "course: DEMO101", "type: lecture", "tags: [vision, 深度学习]", 'aliases: ["Vision Transformer", ViT]', "---",
  "# Vision", "CNN使用卷积，ViT uses attention.", "", "## Metrics", "Accuracy in %, larger is better.",
  "| Model | Accuracy | Sign |", "| :--- | ---: | --- |", "| ViT | 96 | $a \\| b$ |", "| Swin | 98 | best |",
  "| CNN | 94 | baseline |", "", "[[Lab 10#Experiments|lab]] and [[#^convolution]]", "![[diagram.png|200]]",
  "Proof of convolution. ^convolution", "",
].join("\n");

export async function emptyVault() {
  const root = await mkdtemp(join(tmpdir(), "Course Wiki 测试 "));
  const write = async (path: string, content: string) => {
    const location = join(root, path);
    await mkdir(dirname(location), { recursive: true });
    await writeFile(location, content);
  };
  return { root, write, close: () => rm(root, { recursive: true, force: true }) };
}

export async function fixture() {
  const vault = await emptyVault();
  const { write } = vault;
  await Promise.all([
    write(lecture, original), write(lab, "# Experiments\nCompare 卷积 and 过拟合.\n"),
    write(revision, "# 错题\n从 PDDL 错题追溯规划条件。\n"),
    write(map, "# Existing course map\n"), write("DEMO101/Unit Quiz.md", "# Quiz"),
    write("DEMO101/Exam Revision/Cheat Sheet.md", "# Cheat Sheet"),
    write("DEMO101/Exam Revision/Notes.md", "# Revision"),
    write("DEMO202/Week 4 - Search/Safe Intervals.md", "---\ntype: concept\naliases: SIPP\n---\n# Safe Interval Path Planning\nSIPP can solve MAPF subproblems.\n"),
    write("DEMO101/Figures assets/diagram.png", "image"), write("DEMO101/Figures assets/no.md", "# ignored"),
    write("tmp/no.md", "# tmp"), write("output/no.md", "# output"), write(".obsidian/no.md", "# hidden"),
    write("Unlinked attachments/no.md", "# attachment"), write("ignore-me/no.md", "# extra excluded"),
    write("00 - Vault Map.md", "# Vault Map\n"),
  ]);
  return vault;
}
