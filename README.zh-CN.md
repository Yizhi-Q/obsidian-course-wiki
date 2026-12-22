# Evidence Wiki MCP

**把你的 Obsidian Vault 变成 AI 助手的“零幻觉、行级溯源”本地知识库 —— 零云端同步，免配 Node.js 即装即用。**

[![Obsidian Community Plugin](https://img.shields.io/badge/Obsidian-Community%20Plugin-7C3AED?logo=obsidian&logoColor=white)](obsidian://show-plugin?id=course-wiki)
[![GitHub Release](https://img.shields.io/github/v/release/Yizhi-Q/obsidian-course-wiki?color=blue)](https://github.com/Yizhi-Q/obsidian-course-wiki/releases)
[![CI](https://github.com/Yizhi-Q/obsidian-course-wiki/actions/workflows/ci.yml/badge.svg)](https://github.com/Yizhi-Q/obsidian-course-wiki/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache%202.0-green.svg)](LICENSE)
![Platforms](https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android-informational)

[English](README.md) | 简体中文

**Evidence Wiki MCP** *（原名 Course Wiki，插件 ID 保持 `course-wiki`）* 在 Obsidian 本地索引**任意 Markdown 笔记库**（根目录扁平笔记、个人知识库、科研资料、技术文档或课程笔记），提供**精确到物理行号的证据核验**与**完整 Markdown 表格读取**，在原文改动时自动标出过期 Wiki 摘要，并通过 **Model Context Protocol（MCP）** 无缝接入 **Claude Code**、**Cursor**、**Codex**、**Google Antigravity**、**T3 Code** 与 **Claude Desktop**。

![Evidence Wiki MCP 在 Obsidian 中演示 AdamW 搜索、整表跳转、过期引用和实时 MCP 调用](docs/assets/demo-workbench.gif)

---

## 为什么选择 Evidence Wiki MCP？

| 常见 Obsidian MCP / RAG 工具的痛点 | Evidence Wiki MCP 的解法 |
| --- | --- |
| **回答容易幻觉，找不到原话在哪** | 每条命中均返回精确的 **1-based 物理行号**、`content_hash` 与 `evidence_id`，一点直达原文对应行。 |
| **Markdown 表格被按字符切碎、漏行** | 原生解析完整表格（保留公式/行内代码里的 `\|`），支持带哈希校验的行分页，并在编辑器里**一键选中含表头的整张原表**。 |
| **修改原文后，旧摘要悄悄过时** | 为每条引用登记 SHA-256 指纹，支持**整篇文件**或精确到具体 **`heading` 章节 / `table` 表格** —— 改无关段落不误报，前插内容自动重定位，真正受影响的页面立刻标为 **Stale（已过期）**。 |
| **让 AI 写总结时不小心覆盖手写笔记** | 通过 `expected_page_hash` 乐观锁 + **受管 `section_id` 区块** 局部更新，区块外的手写笔记原封不动。 |
| **本地配 MCP 服务折腾 Python / Node 环境** | 插件内置 **本机回环 Streamable HTTP MCP 服务**（`127.0.0.1:37215/mcp`），装完插件一条命令即可连上。 |
| **只能在电脑上用** | 核心检索、表格跳转、当前笔记溯源、覆盖率体检和可选 BYOK 编译全部支持 **macOS、Windows、Linux、iPadOS、iOS 与 Android**。 |

---

## 30 秒快速上手

### 1. 在 Obsidian 安装（需要 Obsidian 1.8.0+）

打开 **Settings → Community plugins → Browse**，搜索 **Evidence Wiki MCP**，点击 **Install** 并启用 —— 或直接打开商店直达链接：[obsidian://show-plugin?id=course-wiki](obsidian://show-plugin?id=course-wiki)。

> 已安装旧版 `Course Wiki` 的用户可直接无缝升级，插件 ID（`course-wiki`）、设置和 MCP 配置全部保留。

### 2. 一条命令接入 AI 助手（零额外依赖）

保持 Obsidian 运行，内置本地 MCP 服务默认监听 `http://127.0.0.1:37215/mcp`（默认只读）：

```sh
# Claude Code
claude mcp add --transport http course-wiki http://127.0.0.1:37215/mcp

# Codex
codex mcp add course-wiki --url http://127.0.0.1:37215/mcp
```

```json
// Cursor（~/.cursor/mcp.json 或项目内 .cursor/mcp.json）
{
  "mcpServers": {
    "course-wiki": {
      "url": "http://127.0.0.1:37215/mcp"
    }
  }
}
```

| 客户端 | 接入方式 |
| --- | --- |
| **Claude Code** | 运行上方命令，再用 `/mcp` 检查连接。（[官方文档](https://code.claude.com/docs/en/mcp)） |
| **Cursor** | 将上方 JSON 合并进 `~/.cursor/mcp.json` 或 `.cursor/mcp.json`（也可直接复制侧边栏 **T3 / Claude JSON → HTTP config**）。若开启了 Token，增加 `"headers": { "Authorization": "Bearer ${env:COURSE_WIKI_TOKEN}" }`。（[官方文档](https://cursor.com/docs/context/mcp)） |
| **Codex** | 运行上方命令。如开启了 Token，附加 `--bearer-token-env-var COURSE_WIKI_TOKEN`。 |
| **T3 Code** | 在本地环境 MCP Servers 添加名为 `course-wiki`、地址为 `http://127.0.0.1:37215/mcp` 的服务，新开会话即可。（[官方文档](https://t3code.atomgit.com/en/user/tools.html)） |
| **Google Antigravity** | 在插件侧边栏顶部 MCP 条中选择 **Antigravity JSON → HTTP config**，合并到 `mcp_config.json`。（[官方文档](https://antigravity.google/docs/ide/mcp)） |
| **Claude Desktop** | 使用下方 stdio 桥接配置，需要 Node.js 20+。支持本地入口，npm 包发布后也可直接用 `npx` 运行。 |

> **目录说明**：自动发现会将 Vault 根目录直属的 `.md` 文件索引为 **Vault root**（MCP ID 为 `.`），并分别索引各顶层文件夹。根目录索引涵盖直属 Markdown 文件与顶层 `Wiki/`，纯平铺 Vault 的索引页为 `Wiki/00 - Vault Wiki Index.md`。如需限定范围，可在 **Settings → Indexed folders** 中指定目录，并用 `.` 纳入 Vault 根目录。

### 3. 一分钟试玩内置示例 Vault（可选）

不想先拿自己的主力笔记试水？仓库自带一个极简示例库 [`examples/demo-vault/`](examples/demo-vault)，打开即可在一分钟内直接看到**改动 `Lecture 2 - Regularization.md` 后哪一页 Wiki 会被标出待复核**（同时区块外的手写笔记原封不动），并体验整表跳转与中英/数学符号搜索，详见 [`examples/README.md`](examples/README.md)。

---

## Obsidian 侧边栏核心体验

| 行级溯源与整表跳转 | 课程健康状况与实时 MCP 调用 |
| --- | --- |
| ![This note 显示已验证的覆盖状态、引用它的 Wiki 页面，并在编辑器中选中第 23–28 行的完整优化器表格](docs/assets/screenshot-search-and-note.png) | ![Courses 显示 33% 的已验证覆盖率，以及只读 MCP 服务的近期成功调用](docs/assets/screenshot-courses-and-mcp.png) |

![ML-101 证据溯源图选中了 Lecture 2 并高亮过期引用，Courses 侧边栏打开了 Check wiki 报告](docs/assets/screenshot-evidence-graph.png)

*选中 Lecture 2，即可沿过期引用追溯到概念页和 Wiki 索引。*

从命令面板打开 **Evidence Wiki MCP: Open sidebar**（也可给 **Evidence Wiki MCP: Focus course search** 绑定快捷键）：

- **顶部可折叠 MCP 状态条（桌面端）**：实时显示状态圆点（在线 / 停止 / 异常）和权限徽章（`Read-only` / `Wiki write`）；展开即可 **Test MCP**、一键生成 **HTTP / Stdio 配置**，并查看最近 20 次工具调用耗时与结果。
- **Search 标签页**：默认跟随当前笔记所在目录，也可切到任意目录或 **All courses**，按角色（`Wiki`、`Lecture`、`Quiz`、`Lab`、`Revision`、`Table`）与 `#tag` 筛选。支持段落级排序、中英双语 `aliases`、缩写识别、数学符号等价（`λ` / `\lambda`、`∇` / `\nabla`）与大小写敏感的 `exact` 精确查找，支持方向键与 Enter 直达。
- **This note 标签页**：随你当前阅读的笔记动态切换：
  - 阅读**原始笔记**时，分别查看 **Needs review**（待复核）和 **Current citations**（有效引用）。**Coverage · Verified** 表示至少有一个从索引可达的 Wiki 页面持有有效引用，其他页面或段落仍可能需要复核。用 **Open Wiki page** 查看结论，用 **View evidence** 选中最新证据行。**Tables** 可选中含表头的整张表格。
  - 阅读 **Wiki 页面**时，**Registered sources** 优先显示有问题的引用，并列出 managed section ID、引用范围和可定位的行号。若目标缺失或有歧义，**Open source** 只打开原始笔记，供你手动定位。若来源文件缺失，请回到 Wiki 页面复核相关结论。
- **Folders 标签页**：查看覆盖进度、首次编译指引、问题数量、**View graph** / **Open Index** / **Open Coverage** 快捷入口和可选的 **Compile changes**（BYOK）。运行 **Check wiki** 后展开 **Citations needing review**，按 Wiki 页面查看待复核引用。**Show more** 每次再显示 20 条。
- **Evidence Provenance Graph 证据血缘图（主编辑区）**：用 **View graph**、**Trace this note** 或 **Open evidence graph for current folder** 浏览 `Wiki Index → 概念页 → 原始资料` 三层关系。选中节点可查看直接引用的 **Citation details** 以及上下游关联，打开证据时保留图谱标签页。大型图谱支持邻居节点分页，移动端窄屏采用纵向布局。
- **自定义嵌套根目录**：在 **Settings → Evidence Wiki MCP → Indexed folders → Browse folders** 中可逐层模糊搜索并添加多个嵌套目录，实时预览笔记数和 Wiki 输出路径。

从 **1.6.0** 起，编辑原始笔记触发刷新时，引用复核列表会保留已展开的分页。在桌面端，从 **This note**、**Check wiki** 或图谱打开引用，会在新的 Source mode 标签页中选中对应的 Markdown 行。

有待复核引用时，可点击 **Review prompt** 生成给 MCP Assistant 的复核请求。它包含当前笔记、所选图谱节点或目录报告范围内的全部问题，包括尚未展开的条目。先审阅修改建议，再决定是否授权写入。更新后重新运行 **Check wiki** 确认结果。

---

## 在桌面端共享编辑器上下文

打开已索引的 Markdown 笔记，进入编辑模式。在命令面板运行 **Preview and share current selection**（选区）、**Preview and share current heading**（光标所在章节）或 **Preview and share current note**（整篇）。预览包含未保存的编辑内容，最多 8,000 个 UTF-16 单元。可选附带最多 10 条引用关联路径。点击 **Share once** 后，可以告诉助手「调用 `wiki_get_context` 解释我选中的这段话」。

共享默认关闭。5 分钟内首个调用该工具的 MCP 客户端会取走快照，敏感内容建议先配置 Bearer Token。切换笔记不会改变快照。运行 **Revoke shared context** 可撤销待领取的快照。快照仅保存在内存中，服务重启后清空。此授权仅控制编辑器快照，原有索引读取权限保持不变。Standalone 模式无法读取编辑器上下文。

## 9 个 MCP 工具与配套 Skills

| 工具 | 作用 |
| --- | --- |
| `wiki_get_context` | 领取一次性编辑器快照或返回不可用原因 |
| `wiki_list_courses` | 列出已索引目录、笔记数量与变更概览 |
| `wiki_search` | 段落 / 关键词 / 精确搜索，支持双语别名、数学符号与 `cited_sources` |
| `wiki_read_evidence` | 带 `content_hash` 校验的有界行读取与超长单行分页 |
| `wiki_read_table` | 结构化 Markdown 表格读取与哈希校验行分页 |
| `wiki_related` | 解析出链、反链与嵌入关系 |
| `wiki_scan_changes` | 分开报告 `source_changed`（原文变更）与 `page_edited`（页面手改） |
| `wiki_write_page` | 基于 `expected_page_hash` 安全写入 `Wiki/` 页面或 `section_id` 区块，支持整文件或 `heading`/`table` 精确引用（默认关闭，需手动开启） |
| `wiki_verify` | 全面检查覆盖率、可达性、断链与过期来源 |

仓库附带两套兼容主流 Agent 客户端的配套 Skill：
- **[course-wiki](skill/course-wiki/SKILL.md)**：证据优先问答、完整表格回读与授权 Wiki 编译工作流。
- **[course-wiki-organizer](skill/course-wiki-organizer/SKILL.md)**：默认只读的 Vault 体检与经用户确认的源笔记整理清单（目录根、排除项、Properties、标题与表格结构）。

---

## 平台支持

| 平台 | 搜索、表格、原文跳转与健康检查 | 可选 BYOK 增量编译 | 本地 MCP |
| --- | --- | --- | --- |
| **macOS、Windows、Linux** | 支持 | 支持 | 本机回环 HTTP 与 Node.js stdio |
| **iPadOS、iOS、Android** | 支持 | 支持 | 仅桌面端 |

---

## 隐私与安全设计

- **零遥测、零云端同步**：索引、检索、证据读取与健康检查 100% 在本机运行。
- **不读写系统剪贴板、纯本地生成复核 Prompt**：点击 **HTTP config** / **Stdio config** / **Review prompt** 会展示已全选的只读文本框，供你手动复制。插件在本地生成复核 Prompt，不会自动发送。提取的信息仅限 Vault 相对路径、section ID、scope 类型与失效原因。分享前请检查文件名。
- **仅本机回环 + 默认只读**：桌面端 HTTP MCP 仅绑定 `127.0.0.1`（可在设置中关闭或开启 Bearer Token）。只有显式打开 **Allow MCP writes** 后才允许更新 `<root>/Wiki/`，MCP 永远不会修改你的原始笔记。
- **内存级调用日志**：**Recent tool calls** 仅在内存中保留最近 20 次调用的时间、工具名、结果与耗时，卸载插件即清空。
- **BYOK 编译默认关闭**：仅当你主动配置 OpenAI 兼容端点、API Key 与模型并手动点击 **Compile changes** 时，才会通过 [Obsidian 原生 `requestUrl` API](https://docs.obsidian.md/Reference/TypeScript%20API/requestUrl) 发送待编译源笔记（自动绕过 CORS，除本机回环外要求 HTTPS）。

---

## 进阶参考

<details>
<summary><strong>本地 stdio 桥接与无头 CLI 模式（Claude Desktop / 离线自动化）</strong></summary>

stdio 桥接需要 Node.js 20+。npm 包发布后，可直接运行：

```sh
npx --yes -- obsidian-course-wiki --vault "/path/to/Vault" --standalone
```

在插件设置的 **Stdio entry** 中填写 `npx`，即可在侧边栏生成对应的 **Stdio config**。省略 `--standalone` 时，CLI 会尝试连接运行中的 Obsidian。

如需使用本地入口，可从源码构建：

```sh
npm ci && npm run build
# 生成 dist/course-wiki-mcp.mjs
```

在插件设置的 **Stdio entry** 中填入 `course-wiki-mcp.mjs` 的绝对路径，即可在侧边栏生成 **Stdio config**。

启动时会自动检测同 Vault 的 Obsidian HTTP MCP：
- 若正在运行 → 自动桥接请求到 Obsidian（自动透传协商协议版本与环境变量 `COURSE_WIKI_TOKEN`）。
- 若未运行（或传入 `--standalone`）→ 无缝切为无头模式直接索引 Vault，并读取 `data.json` 中的 **Indexed folders**（可用多个 `--course <相对路径>` 覆盖，`--course .` 表示 Vault 根目录及其 Wiki）。
- 自定义配置目录请传 `--config-dir <目录名>`（默认 `.obsidian`）；无头写入需显式传入 `--allow-write`。

使用 npm 包的 `claude_desktop_config.json` / T3 Code 配置示例：

```json
{
  "mcpServers": {
    "course-wiki": {
      "command": "npx",
      "args": ["--yes", "--", "obsidian-course-wiki", "--vault", "/path/to/Vault"]
    }
  }
}
```

```sh
# Claude Code / Codex stdio 接入
claude mcp add --transport stdio course-wiki -- node /path/to/course-wiki-mcp.mjs --vault "/path/to/Vault"
codex mcp add course-wiki -- node /path/to/course-wiki-mcp.mjs --vault "/path/to/Vault"
```

若在客户端 JSON 中使用本地入口，将 `command` 设为 `node`，并将 `args` 设为 `["/path/to/course-wiki-mcp.mjs", "--vault", "/path/to/Vault"]`。如果 Windows 客户端无法启动 `npx`，可将 **Stdio entry** 设为 `C:\Tools\course-wiki-mcp.mjs` 等本地路径，并在 **Node executable** 中填入 `node.exe` 的完整路径。

</details>

<details>
<summary><strong>证据与表格分页协议</strong></summary>

- Wiki 搜索结果的 `cited_sources` 包含来源路径、`cited_hash`、`status`（`current` / `stale` / `missing`），以及可选的 `scope`（`heading` / `table`）、`section_id` 和 `reason`（`content_changed` / `anchor_missing` / `anchor_ambiguous` / `source_missing`）。优先通过 `location.evidence_id`（最新）或 `latest.evidence_id`（唯一重定位后的过期引用）读取；当目标消失或存在歧义时不会返回误导性位置，请按路径重新检索或读取。
- `wiki_write_page` 支持整文件引用（`"Research/Experiments.md"` 或 `{ path, content_hash }`）以及精确范围引用（`{ evidence_id, scope: "heading" | "table" }`）。精确引用只追踪对应唯一章节（含子章节）或完整结构化表格的文本变化，并在文首插入内容或新增其他表格时自动重定位；精确引用无法自动感知范围外的语义变化，依赖整篇上下文的综述、跨章节内容或 `ambiguous` / `html_table` 表格请继续使用整文件引用。
- **版本兼容性**：`.wiki_state.json` 保持 `version: 1`，旧状态零迁移。旧版插件仍可依靠文件哈希保守读取 `1.5.0` 状态，但使用旧版重写页面会丢弃未知的精确引用字段。
- `wiki_read_table` 接受 `evidence_id` 或 `path` + 1-based `table_index`（默认 40 行，上限 200），续页时需同时传入 `next_row`（作为 `row_start`）与 `content_hash` 直至不再返回 `next_row`。
- 标记为 `structure: "ambiguous"` / `"html_table"` 的表格以及 `oversized_header` / `oversized_row` 行号可直接配合 `wiki_read_evidence` 按物理行号回读原文。
- 超长单行通过 UTF-16 `next_char_offset` → `char_offset` + `content_hash` 切片分页，文件改动时需从新版本重新读取。

</details>

<details>
<summary><strong>Coverage 五态分类与跨讲受管区块</strong></summary>

`wiki_verify` 与 `Coverage.md` 将全部原始笔记划分为 5 组互斥状态（可达性从 Wiki Index 出发，`Coverage.md` 自身链接不计入覆盖）：

| 字段 | 判定规则 |
| --- | --- |
| `verified_sources` | 可达 Wiki 页面已登记当前来源哈希 |
| `stale_sources` | 可达页面仅登记了旧版本来源哈希 |
| `unreachable_sources` | 仅被孤立概念页登记引用 |
| `linked_only_sources` | 可达页面仅包含普通双链，未登记引用哈希 |
| `uncovered_sources` | 既无登记引用，也无可达页面的普通链接 |

外部 MCP 可通过传入稳定 `section_id`、可选 `section_title`、该讲 `cited_sources` 和 `expected_page_hash`（新页传 `null`）在同一概念页维护分讲区块；如需让 BYOK 也参与更新，可在概念页 Frontmatter 添加 `course_wiki_sources: ["ML-101/Lecture 1.md", "ML-101/Lecture 2.md"]`。

</details>

<details>
<summary><strong>手动安装与从源码构建</strong></summary>

**手动安装**：从 [GitHub Releases](https://github.com/Yizhi-Q/obsidian-course-wiki/releases) 下载 `main.js`、`manifest.json` 和 `styles.css`，放到 `<vault>/.obsidian/plugins/course-wiki/`，重载 Obsidian 并启用 **Evidence Wiki MCP**。

**源码构建与测试**（Node.js 20+）：

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run build
npm run acceptance:vault -- --deployment-check
npm run deploy:vault -- --vault "/path/to/Vault"
```

对任意本地 Vault 执行只读验收：

```sh
npm run acceptance:vault -- --vault "/path/to/Vault"
```

架构约束、Obsidian 官方审查标准与 PR 流程请参见 [CONTRIBUTING.md](CONTRIBUTING.md)。

</details>

---

## 开源许可与致谢

本项目采用 [Apache License 2.0](LICENSE) 开源许可，为独立 TypeScript 实现，设计灵感源自 Apache-2.0 项目 [jonex-wiki](https://github.com/yuezhiai/jonex-wiki)，署名详情见 [NOTICE](NOTICE)。
