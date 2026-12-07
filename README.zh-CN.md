# Evidence Wiki MCP

[English](README.md) | 简体中文

**Evidence Wiki MCP** *（原名 Course Wiki，插件 ID 保持 `course-wiki`）* 用于在 Obsidian 本地索引你的笔记与课程材料，核验精确行号证据与完整 Markdown 表格，并通过 Model Context Protocol（MCP）开放给外部大模型助手。通过三分区侧边栏（**Search**、**This note**、**Courses**）即可快速定位原文行号，或直接接入 T3 Code、Claude Code、Codex、Antigravity 与 Claude Desktop。

默认将含 Markdown 笔记的顶层目录识别为课程或知识根目录。可在 **Settings → Evidence Wiki MCP → Course folders** 中点击 **Browse folders**，逐层输入关键词筛选文件夹，进入目标目录后选择 **Use this folder**。可以重复添加目录，也可以每行粘贴一个 Vault 相对路径。核对预览后点击 **Apply course folders** 生效。实时预览会显示名称、根路径、笔记数和 Wiki 输出目录。设置后仅索引指定的根目录，每个目录写入自己的 `<root>/Wiki/`。清空列表即可恢复自动发现。索引器会根据路径、文件名和 frontmatter 自动分类笔记角色，用正文标题定位章节，并在原文发生变动时标记过期证据。在命令面板中打开 **Evidence Wiki MCP: Open sidebar** 即可进行中英双语检索、筛选表格结果、查看当前笔记证据与覆盖率进度条；在桌面端，顶部折叠状态条还提供 MCP 连通自检、最近工具调用日志和客户端配置。

**Search** 标签页默认跟随当前笔记所在目录，可切换到任意目录或 **All courses**，再按 Wiki、Lecture、Quiz、Lab、Revision、Table 和 Frontmatter Tag 筛选。用 **Evidence Wiki MCP: Focus course search** 直接聚焦搜索。结果展示章节和高亮命中词，支持方向键与 Enter。点击时会核对文件版本，必要时重新定位。Wiki 命中可直达核对来源，过期引用会提供最新原文入口。**Courses** 标签页中，每张卡片展示覆盖率进度条、语义化状态徽章、**Open Index** 和 **Open Coverage** 快捷入口，以及自动隐藏空分组的可点击体检报告。

### 在 This note 标签页阅读当前笔记

打开讲义，在 **This note** 中查看与课程体检一致的覆盖状态。点 **Cited by** 下的页面可查看登记过这篇讲义的 Wiki 引用。点 **Tables** 下的表格可在编辑器中选中含表头的整张原表。如果列表显示后原文有改动，列表会刷新，请再选一次表格。

打开 Wiki 页面后，**Registered sources** 列出登记的来源及状态。点击当前或已过期的来源会打开最新原文，有对应标题或 block 时会定位到那里。缺失的来源会显示路径。即使搜索固定在另一门课，卡片也会跟随当前笔记切换。打开索引以外的文件时，卡片自动隐藏。

`auto` 和 `keyword` 会联合匹配同一章节内的段落、标题、表格和双语 `aliases`，支持明确写出的缩写、短语首字母以及 `λ` / `\lambda`、`∇` / `\nabla` 等数学符号映射。`mode: "exact"` 按原文大小写逐字查找，保留 1-based 物理行号。笔记修改、移动或删除时增量更新索引。

分页读取长行或表格时，非零的 `char_offset` 或 `row_start` 需要搭配上一页返回的 `content_hash` 或 `evidence_id`。如果原文已经变化，请从当前版本重新读取。

MCP 客户端可区分 `source_changed` 和 `page_edited`。更新已有页面时，将读取到的目标页 `content_hash` 作为 `expected_page_hash` 传入。创建页面时传入 `null`。发生冲突时，重新读取并合并后再写入。

## 平台支持

| 平台 | 搜索、表格、原文跳转与健康检查 | 可选 BYOK 增量编译 | 本地 MCP |
| --- | --- | --- | --- |
| macOS、Windows、Linux | 支持 | 支持 | 本机回环 HTTP 与 Node.js stdio |
| iPadOS、iOS、Android | 支持 | 支持 | 仅桌面端 |

## 隐私与网络说明

- Course Wiki **零遥测、零云端同步**。索引、搜索、证据读取与健康检查全部在本地完成。
- Course Wiki **从不读取或写入系统剪贴板**。点击侧边栏的 **HTTP config** 或 **Stdio config** 会在侧边栏中展示已全选的只读配置框，由你手动按 `Ctrl+C` / `Cmd+C` 复制。
- 桌面端内置的 Streamable HTTP MCP 服务仅绑定本机回环地址 `127.0.0.1`。默认开启，可在插件设置中关闭；也可设置 Bearer Token 限制本机客户端访问。MCP 默认只读。
- 展开桌面 MCP 状态条，**Recent tool calls** 会显示内置服务最近完成的 20 次已知工具调用，包含 stdio bridge 转发的调用。每条记录仅含完成时间、工具名、成功或失败状态及耗时。日志只保存在内存中，插件卸载或重载时清空。独立 CLI 的调用不进入此日志。
- 自带密钥（BYOK）编译功能**默认关闭**。仅当你在 Course Wiki 设置中填写 OpenAI 兼容的 API Base URL、API Key 和模型，并手动触发 **Compile changes** 或 **Course Wiki: Compile wiki for current course** 时，插件才会将待编译源笔记的 Markdown 正文、Vault 相对路径、笔记角色与编译提示词发送至你配置的服务商。API Key 仅保存在本机插件设置中。插件在所有平台上均通过 [Obsidian 原生 `requestUrl` API](https://docs.obsidian.md/Reference/TypeScript%20API/requestUrl) 发起请求，自动绕过浏览器 CORS 限制。请填写最终的 HTTPS API Base URL（HTTP 仅允许用于本机回环地址）。
- 接入本地 MCP 的客户端可通过本地连接读取笔记片段，后续如何处理这些内容由该客户端自身的模型服务商与隐私设置决定。若你开启 **Allow MCP writes**，写入工具仅可在已索引课程的 `Wiki/` 子目录内更新 Markdown 和依赖状态，不会修改课程原文或 Course Map。

## 安装方式

需要 Obsidian 1.8.0 或更高版本。

### 通过 Obsidian 社区插件市场安装（推荐）

1. 在 Obsidian 中打开 **Settings → Community plugins**（如开启了安全模式请先关闭）。
2. 点击 **Browse**，搜索 **Evidence Wiki MCP** 并点击 **Install**。
3. 安装完成后启用 **Evidence Wiki MCP**。

也可以直接通过链接在 Obsidian 中打开插件页：[obsidian://show-plugin?id=course-wiki](obsidian://show-plugin?id=course-wiki)。已安装的 `Course Wiki` 用户可直接无缝升级，保留全部设置与 MCP 配置。

### 手动安装

从 [GitHub Releases](https://github.com/Yizhi-Q/obsidian-course-wiki/releases) 下载 `main.js`、`manifest.json` 和 `styles.css`，放到 Vault 的 Obsidian 配置目录（默认为 `.obsidian`）下的 `plugins/course-wiki/` 中。重载 Obsidian 后，在 **Settings → Community plugins** 中启用 **Evidence Wiki MCP**。

### 从源码构建

需要 Node.js 20+ 和 npm。在仓库根目录运行：

```sh
npm ci
npm run build
npm run deploy:vault -- --vault "/path/to/Vault"
```

构建产物输出到 `dist/`。部署脚本也支持通过环境变量 `OBSIDIAN_VAULT` 指定 Vault，默认写入 `.obsidian` 配置目录；如果你修改了 Obsidian 配置目录名，请手动复制三个插件文件到对应位置。更新已有安装后请重载 Obsidian。

## 接入 MCP 客户端

MCP 连接需在桌面端使用。

### Streamable HTTP（推荐，零额外安装）

保持 Obsidian 和 Course Wiki 插件运行后，本机客户端可直接连接内置端点 `http://127.0.0.1:37215/mcp`，无需安装 Node.js 或单独的桥接脚本。侧边栏会显示当前生效的地址并提供 **HTTP config** 按钮。若配置了 Bearer Token，请在客户端添加 `Authorization: Bearer <token>` 请求头或对应的 Token 配置。

| 客户端 | 配置方式 |
| --- | --- |
| T3 Code | 在本机环境的 MCP Servers 中添加名为 `course-wiki`、URL 为上述地址的服务，然后新开 Agent 会话。详见 [T3 Code MCP 文档](https://t3code.atomgit.com/en/user/tools.html)。 |
| Claude Code | 运行 `claude mcp add --transport http course-wiki http://127.0.0.1:37215/mcp`，再用 `/mcp` 检查连接。详见 [Claude Code MCP 文档](https://code.claude.com/docs/en/mcp)。 |
| Codex | 运行 `codex mcp add course-wiki --url http://127.0.0.1:37215/mcp`。如设置了 Token，附加 `--bearer-token-env-var COURSE_WIKI_TOKEN` 并配置对应环境变量。 |
| Google Antigravity | 在 Course Wiki 侧栏选择 **Antigravity JSON** 和 **HTTP config**。将 `course-wiki` 条目合并到 Antigravity 的 `mcp_config.json` 中的 `mcpServers`。如果配置包含 `YOUR_COURSE_WIKI_TOKEN`，请将其替换为实际 Token。[Antigravity MCP 文档](https://antigravity.google/docs/ide/mcp) |
| Claude Desktop | 使用下方本地 stdio 配置桥接到本机 HTTP 服务。 |

### 本地 stdio 桥接与无头模式

如需使用 `stdio` 桥接或在 Obsidian 关闭时直接无头运行，请从源码目录执行 `npm ci && npm run build` 生成 `dist/course-wiki-mcp.mjs`，将其放在固定路径并使用 Node.js 20+ 运行。在点击侧边栏的 **Stdio config** 之前，可先在 Course Wiki 设置的 **Stdio entry** 中填入该绝对路径。

**Google Antigravity** 可选择 **Antigravity JSON** 和 **Stdio config** 获取带 `command` 和 `args` 的条目，再将其合并到 `mcp_config.json` 的 `mcpServers`。在 Antigravity IDE 中通过 **MCP Servers → Manage MCP Servers → View raw config** 打开配置。[Antigravity MCP 文档](https://antigravity.google/docs/ide/mcp)

桌面侧栏的 **Test MCP** 通过只读请求检查运行中的 HTTP MCP，显示端点、协商协议、Vault 匹配结果、写权限和索引课程数。Stdio bridge 会向 Obsidian 转发协商版本。若 **Stdio entry** 留空或仍为示例路径，**Stdio config** 会同时展示模板与路径配置提示。

该入口启动时会自动检测同 Vault 的 Obsidian HTTP MCP 是否正在运行：若在运行则自动桥接请求到 Obsidian；若未运行则无缝切换为无头模式直接索引 Vault。若你的 Vault 使用了自定义配置目录，可传入 `--config-dir <Vault 内相对目录>`（CLI 默认为 `.obsidian`，而 **Stdio config** 会自动填入 Obsidian 当前配置目录）。传入 `--standalone` 可强制始终无头运行。无头模式会读取插件 `data.json` 中的 **Course folders**，也可重复传入 `--course <Vault 相对目录>` 来覆盖保存的根目录并直接以无头模式运行。无头模式默认只读，如需写入课程 `Wiki/` 请显式传入 `--allow-write`。若 Obsidian 端点配置了 Token，请在 stdio 客户端环境变量中设置 `COURSE_WIKI_TOKEN`。

**T3 Code** 可在本地环境的 MCP 配置中使用以下 `command` 和 `args`；**Claude Desktop** 可通过 **Settings → Developer → Edit Config** 将其合并进 `claude_desktop_config.json` 并完全重启。如果桌面应用的 `PATH` 找不到 `node`，请填写 Node.js 可执行文件的绝对路径：

```json
{
  "mcpServers": {
    "course-wiki": {
      "command": "node",
      "args": ["/path/to/course-wiki-mcp.mjs", "--vault", "/path/to/Vault"]
    }
  }
}
```

Windows 用户可将 **Stdio entry** 设为类似 `C:\Tools\course-wiki-mcp.mjs` 的路径；若 `node` 已在客户端的 `PATH` 中则直接填 `node`，否则在 **Node executable** 中填入 `node.exe` 的完整路径。**Stdio config** 会自动处理 Windows 路径转义和带空格的路径参数。

**Claude Code** 或 **Codex** 可直接运行对应命令：

```sh
claude mcp add --transport stdio course-wiki -- node /path/to/course-wiki-mcp.mjs --vault "/path/to/Vault"
codex mcp add course-wiki -- node /path/to/course-wiki-mcp.mjs --vault "/path/to/Vault"
```

MCP 服务共提供 8 个工具：列出课程、检索笔记、读取原文证据与完整表格、查询关联双链、扫描增量变更、写入课程 Wiki 页面以及运行健康检查。仓库为兼容 Skill 的客户端附带两套互补工作流：

- [course-wiki](skill/course-wiki/SKILL.md)：通过 Course Wiki MCP 进行“证据优先”的课程检索、完整表格回读与授权 Wiki 编译。
- [course-wiki-organizer](skill/course-wiki-organizer/SKILL.md)：默认只读的 Vault 审计与经用户确认的源笔记整理（课程根目录、排除项、Properties、标题层级、简单表格以及仅输出清单的移动/重命名计划）。依托客户端在用户授权 Vault 范围内的本地文件权限运行，不依赖 MCP，也无需开启 **Allow MCP writes** 或 BYOK；仅有 Course Wiki MCP 时仍可诊断已索引课程并给出设置建议。

## 证据和表格分页

- Wiki 搜索结果的 `cited_sources` 包含来源路径、引用时的 hash 和 `current`、`stale` 或 `missing`。使用 `location.evidence_id` 读取当前引用，或使用 `latest.evidence_id` 打开过期引用的最新原文。来源内有章节链接时会优先定位到该章节。
- `wiki_read_table` 用 `evidence_id` 或 `path` 加 1-based `table_index` 读取。默认最多返回 40 行，小表通常一次返回全部行和 Markdown。请求下一页时，将 `next_row` 传为 0-based `row_start`，并带上 `content_hash`，直到响应不再包含 `next_row`。可用 `limit` 指定上限，最大为 200。较大的响应通过 `content[0].text` 提供 JSON，小响应也提供 `structuredContent`。
- `structure: "ambiguous"` 或 `"html_table"` 表示无法可靠输出结构化行。按原始行号和表格 evidence ID 阅读 Markdown。`oversized_header` 或 `oversized_row` 给出需要通过 `wiki_read_evidence` 读取的物理行号。只有检查了完整表格才能得出表格结论。
- 对于超长单行，用同一行号和 `content_hash` 重读并将 `next_char_offset` 传为 `char_offset`。偏移按 UTF-16 计，可用 `max_chars` 缩小读取范围。分页中遇到文件版本变化时，从新版本重新开始。

## Coverage 与跨讲编译

`wiki_verify` 和 BYOK 生成的 `Coverage.md` 报告五组互斥来源。普通导航从 Wiki Index 出发，Coverage 报告链接不参与覆盖计算。

| 字段 | 判定 |
| --- | --- |
| `verified_sources` | 可达 Wiki 页引用了当前来源 hash |
| `stale_sources` | 可达页只登记了旧版来源 hash |
| `unreachable_sources` | 来源仅被孤立概念页登记引用 |
| `linked_only_sources` | 可达页仅有普通链接，例如同周 Quiz |
| `uncovered_sources` | 没有登记引用，也没有来自可达页的链接 |

BYOK 的逐讲生成页位于 `Wiki/Compiled/`，它的生成状态与外部 MCP 登记的引用独立。编译会更新受管区块，并保留区块外的手写内容。旧版受管区块仍可增量更新，检测到区块内有手写改动时会提示人工复核。

外部 MCP 可为同一个概念页调用 `wiki_write_page`，传入稳定的 `section_id`、可选的 `section_title`、该讲的 `cited_sources`，以及当前 `expected_page_hash`（新页传 `null`）。每个区块分别记录来源版本。要让 BYOK 也更新同一个概念页，在它的 Frontmatter 添加来源路径，例如 `course_wiki_sources: ["Courses/CS101/Lecture 1.md", "Courses/CS101/Lecture 2.md"]`。BYOK 为每个来源更新单独的 `source-<SHA-256 of Vault-relative source path>` 区块。两种方式可以使用同一 ID 共享区块，也可以分别维护区块。

## 开发与测试

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run acceptance:vault -- --deployment-check
```

CI 在 Ubuntu 和 Windows 上分别覆盖 Node.js 20 与 24。测试集涵盖 CRLF 行尾证据定位、Windows 路径规范化，以及在无 Node API 的模拟移动端环境中运行构建后的插件。验收脚本会创建临时示例 Vault，验证打包后的 stdio 服务、完整源表格回读，并核对无意外文件改动。如需针对你自己的 Vault 做只读验收，构建后运行 `npm run acceptance:vault -- --vault "/path/to/Vault"`。

架构约束、Obsidian 审查规范与 PR 提交流程请参见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 开源许可与致谢

Course Wiki 采用 [Apache License 2.0](LICENSE) 开源许可。本项目为独立的 TypeScript 实现，设计灵感源自 Apache-2.0 开源项目 [jonex-wiki](https://github.com/yuezhiai/jonex-wiki)，署名详情见 [NOTICE](NOTICE)。
