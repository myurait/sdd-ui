# sdd-ui

[English](README.md) | [日本語](README.ja.md) | 简体中文

`sdd-ui` 是一款面向规范驱动开发（Spec-Driven Development, SDD）与 AI-DLC 项目的本地交互式 DAG 可视化与审批 UI。

它以完全非侵入的方式，将 **AI-DLC**、**Kiro / cc-sdd**、**GitHub Spec Kit** 或普通 Markdown 中的需求、用户故事、设计组件、问答决策和实现任务导入到 `.sdd-ui/` 侧车目录中，绝不修改原始 Markdown 文档。

## 在线演示（GitHub Pages）

无需本地安装，即可直接在浏览器中体验 AI-DLC / Kiro / Spec Kit 的规范依赖图、失效传播、差异审计与审批交互（演示环境中的提交操作仅在浏览器内存中模拟）：

- **演示地址**：https://myurait.github.io/sdd-ui/
- 内置 MIT 与 AWS 官方 MIT-0 示例项目（可通过顶部下拉框切换）：
  - **AI-DLC（自举示例）— SDD-UI** — `sdd-ui` 自身采用零注释标准 AI-DLC 编写的规范图（`aidlc/spaces/default/intents/01-sdd-ui-core`：`requirements-analysis` → `application-design` → `functional-design`）
  - **AI-DLC（失效与审批演练）** — 交互式 MIT 演练项目（`examples/aidlc-walkthrough`），完整展示直接失效、级联失效、带 Markdown 差异的替换（`replace`）、重绑父节点（`rebind`）、重新生效（`revalidate`）与新建审批（`approve`）
  - **AI-DLC（AWS 官方 MIT-0）** — `aws-samples/sample-auto-map-tagger`（`requirements` + `user-stories`，附带第 2 阶段语义父节点关联建议）
  - **Kiro（AWS 官方 MIT-0）** — `aws-samples/eks-multi-cluster-gitops`（58 个节点，需求到任务 100% 确定性追溯）
  - **GitHub Spec Kit（任务 DAG 示例）** — `examples/speckit-sample`（`用户故事 → 功能需求 → Q&A → 验收标准`、`research.md`、`data-model.md` 及 4 阶段 `depends on` 任务波次）

## 解决的核心痛点

在 SDD 开发中，项目很快会积累大量 Markdown 规范文档（`requirements.md`、`spec.md`、`research.md`、`data-model.md`、`design.md`、`tasks.md`、`*-questions.md`）。仅靠平铺阅读文件很难回答以下三个问题：

1. **依赖血缘（Lineage）**：哪些下游设计、数据模型或任务依赖于某条上游需求？
2. **失效与影响范围（Blast Radius）**：当上游需求修订或废弃时，哪些下游规范随之失效并需要重新核对？
3. **AI 建议的人工审批**：AI 当前建议对哪些节点执行重新生效、替换、重绑父节点或废弃，具体的差异依据是什么？

`sdd-ui` 按开发阶段与子列清晰呈现规范依赖图，自上而下动态计算失效传播，支持在本地浏览器 UI 中审阅差异并一键提交审批决定，并通过 `sdd-ui check --strict` 在实现前把关。

## 支持的 SDD 格式

| 格式 | 自动识别结构 | 提取节点与关联 |
|---|---|---|
| **AI-DLC** | `aidlc/spaces/<space>/intents/<intent>/` 或 `aidlc-docs/`（v1 与 2.x） | 各阶段规范（`FR-*`、`NFR-*`、`US-*`、`BR-*`、`ADR-*`、表格）、问答（`*-questions.md`）、跨阶段回流引用 |
| **Kiro / cc-sdd** | `.kiro/specs/<feature>/`（`requirements.md`, `design.md`, `tasks.md`, `research.md`） | `REQ-*`、`COMP-*`（含 `Summary-only`）、`TASK-N.M`、`_Requirements:` / `\| Requirements \|` 关联 |
| **GitHub Spec Kit** | `specs/<feature>/`（`spec.md`, `research.md`, `data-model.md`, `plan.md`, `tasks.md`） | `US-*`、`FR-*`（含 `FR-005b` 等后缀修订号）、`SC-*`、`## Clarifications`、`### Decision:`、`ENT-*`、`T###`（`[USN]`, `depends on`） |
| **独立 Markdown** | 通过 `sdd-ui doc add` 注册的任意文档 | `[UID]` 或 `FR-*` / `ADR-*` / `BR-*` 标题与列表项 |

## 核心特性

- **零源文档污染（`.sdd-ui/`）**：所有图元数据、变更历史与建议均保存在 `.sdd-ui/`，绝不向源 Markdown 插入任何注释标签。
- **阶段与子列自适应画布**：
  - AI-DLC 自动拆分为 `起点规范 → Q&A → Q&A 派生规范`
  - Spec Kit `spec.md` 自动拆分为 `用户故事 → 功能需求 → Q&A → 验收标准`
  - 大规模任务列表按阶段内依赖深度（`Step 1 → Step N`）、用户故事分泳道或紧凑双列网格自动排布
- **动态失效传播与折叠差异**：上游修订或废弃自动触发下游失效，审批抽屉区分直接失效与级联失效，提供预览 / Split / Unified 三种差异视图。
- **审批 UI 驱动工作流**：AI 通过 `sdd-ui propose` 提交建议，人工在浏览器中预览应用前后的门禁状态后统一确认。
- **两阶段混合接入**：先通过 `sdd-ui adopt` 进行零误报的确定性显式引用关联，再针对未关联节点由 AI 结合语义补充父节点建议。
- **三语支持（英文 / 日文 / 简体中文）**：首次访问根据浏览器语言自动选择，并可在菜单中随时切换 `EN / 日本語 / 中文`（支持 `?lang=en|ja|zh`）；CLI 同时支持中/英/日操作与来源别名。
- **多仓库切换**：通过 `sdd-ui ui --add-repo <path>` 在同一个本地 UI 中切换查看多个 SDD 项目。

## 快速开始

### 一条命令零配置体验（不创建 `.sdd-ui/`）

```bash
# 在任意现有 AI-DLC / Kiro / GitHub Spec Kit 仓库根目录直接运行
# 自动识别规范目录并导出单文件 HTML，完全不修改仓库文件
npx sdd-ui view --open
```

### 安装 / 运行（需要 Node.js >= 20）

```bash
# 使用 npx 直接运行（无需全局安装）
npx sdd-ui --help

# 或全局安装
npm i -g sdd-ui

# 或从源码构建
git clone https://github.com/myurait/sdd-ui.git
cd sdd-ui
npm ci && npm run build
```

### 在 Kiro 或 GitHub Spec Kit 仓库中使用

```bash
# 1. 初始化 .sdd-ui/ 侧车目录
sdd-ui init
sdd-ui baseline set

# 2. 非侵入导入 SDD 规范目录（自动识别 Kiro 或 Spec Kit）
sdd-ui sdd sync .kiro/specs/my-feature
# 或：sdd-ui sdd sync specs/001-my-feature

# 3. 确定性推断父节点关联并生成可审批建议
sdd-ui adopt

# 4. 启动本地交互式审批 UI（http://127.0.0.1:8765/）
sdd-ui ui

# 或导出无需服务器的单文件只读 HTML 视图
sdd-ui view -o spec-dag.html
```

### 在 AI-DLC 项目中使用

```bash
sdd-ui init
sdd-ui baseline set
sdd-ui aidlc sync --record aidlc/spaces/default/intents/my-intent
sdd-ui adopt
sdd-ui ui
```

### CI / 实现前门禁与一致性评估

```bash
# 若仍有未处理的失效或待审批规范，返回退出码 2
sdd-ui check --strict

# 输出确定性评估指标（DAG 无环、下游关联率、最大影响半径比）
sdd-ui eval
```

## 核心 CLI 命令

| 命令 | 说明 |
|---|---|
| `sdd-ui init` | 初始化 `.sdd-ui/` 侧车目录及 `.gitignore` / `.gitattributes` 规则 |
| `sdd-ui sdd sync <dir>` | 非侵入导入 Kiro / cc-sdd 或 GitHub Spec Kit 规范目录 |
| `sdd-ui aidlc sync --record <dir>` | 导入 AI-DLC 的 intent 目录 |
| `sdd-ui sync` | 重新读取已注册 Markdown 文档并重算失效状态 |
| `sdd-ui adopt` | 基于显式引用确定性推断父节点候选并生成 UI 建议 |
| `sdd-ui propose <UID> --action <act> --text <reason>` | 创建 AI 审批建议（支持 `approve`/`revalidate`/`rebind`/`replace`/`discard` 及中文/日文别名） |
| `sdd-ui ui [--port 8765] [--add-repo <path>] [--allow-host <host[:port]>]` | 启动本地交互式审批 Web UI（仅监听 `127.0.0.1`；通过 Tailscale Serve 或反向代理访问时，用 `--allow-host` 放行对应的 `Host`） |
| `sdd-ui view [-o <path>] [--open]` | 导出无需服务器的单文件 HTML 视图（可直接 `file://` 打开；未初始化 `.sdd-ui/` 时自动检测 AI-DLC / Kiro / Spec Kit） |
| `sdd-ui check [--strict] [--json]` | 检查失效与待审批项（`--strict` 在阻断时返回退出码 2） |
| `sdd-ui eval [--json]` | 输出关联率、最大层级、单条成文率与最大影响半径比 |
| `sdd-ui context` | 导出供 AI 提示词使用的有效规范与禁止引用（失效/废弃）清单 |

## 安全模型

- 本地 UI 服务器仅绑定 `127.0.0.1`，拒绝非回环地址。
- 修改状态的 `POST /api/*` 请求强制校验同源（Same-Origin）与 `application/json`。
- 本地临时文件（`.sdd-ui/.clone-id`、`.sdd-ui/.view/`、`.sdd-ui/proposals/`）自动写入 `.gitignore` 排除。

## 开源协议

MIT — 详见 [LICENSE](LICENSE)。
