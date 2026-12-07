# Demo Vault

`examples/demo-vault/` is a tiny, self-contained Obsidian vault you can open in 30 seconds to test **Evidence Wiki MCP** without touching your personal notes (and to capture clean screenshots).

## What's Inside (`ML-101`)

- `Lecture 1 - Gradient Descent.md` — **Verified** source with bilingual aliases (`梯度下降`, `GD`), math symbols (`\nabla`), and an optimizer comparison table.
- `Lecture 2 - Regularization.md` — **Stale** source (edited after the Wiki cited it) to demonstrate automatic stale-evidence detection.
- `Lab 1 - Optimizer Benchmark.md` — **Uncovered** source with a validation results table, ready for your MCP assistant to read and summarize.
- `Wiki/00 - ML-101 Wiki Index.md` — Reachable course index page.
- `Wiki/Optimization & Generalization.md` — Shared concept page combining a preserved handwritten note with two managed lecture sections.

## Quick Try

1. Open `examples/demo-vault` as an Obsidian vault and enable **Evidence Wiki MCP**.
2. Open **Evidence Wiki MCP: Open sidebar**:
   - **Search**: try `AdamW`, `梯度下降`, or `\nabla`, or filter by **Table**.
   - **This note**: open `Lecture 1 - Gradient Descent.md` to jump directly to its full table, or open `Optimization & Generalization.md` to inspect current vs. stale registered citations.
   - **Courses**: see `Verified 1 / 3 (33%)`, `1 uncovered`, and `1 source changes`.
3. Connect Claude Code, Codex, Antigravity, T3 Code, or Claude Desktop via MCP and ask:
   > *"Read the benchmark table in `ML-101/Lab 1 - Optimizer Benchmark.md` and add a cited section to `Optimization & Generalization.md` without touching my handwritten note."*
