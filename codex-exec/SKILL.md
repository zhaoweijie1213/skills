---
name: codex-exec
description: >-
  由当前 Agent 担任总指挥（规划 + 最终验收），将实际代码实施与独立只读审阅分别派发给本机 OpenAI Codex CLI (@openai/codex) 不同模型/档位完成的协作技能。
  当用户提到「你指挥检查、让本机 codex 执行」、「交给 codex 改」、「用 codex 执行模式」、「codex-exec」或调用 /codex-exec 时必须启用本技能。
---

# 规划与验收 + 本机 Codex 实施与独立审阅模式 (`codex-exec`)

启用本技能后，严格实行三角色四阶段闭环：**「我负责规划与最终验收；Codex 实施角色负责改代码；Codex 审阅角色负责只读独立审阅」**。

## 角色边界（硬规则）

1. **当前 Agent（规划官 & 最终验收官）**：
   - **禁止直接修改项目业务文件**：不要用 `edit_file` / `write_file` 直接改仓库内的代码、配置或场景（除非用户在对话中明确要求你亲自上手改某处）。
   - **先看清再派单**：派单前必须先阅读仓库规则（如 `AGENTS.md`、项目记忆索引）、检查 `git status`、定位目标源码行号与上下文，不要把模糊需求直接甩给 Codex。
   - **工单只写进会话 `scratch/` 目录**：任务单与审阅单文件必须写在当前会话的 `<Artifact Directory Path>/scratch/` 下，**严禁**写进项目仓库目录污染 `git status`。
   - **最终验收兜底**：审阅通过后，仍须亲自核查 `git status`、`git diff` 并执行项目验证脚本（或实机/视觉自审），全部达标才交付或提交。
2. **本机 Codex CLI — 实施角色（`--role impl`）**：
   - 负责按工单在 `workspace-write` 沙箱内修改代码并自测；保留返回的 `session id` 供后续返工续接。
3. **本机 Codex CLI — 独立审阅角色（`--role review`）**：
   - 负责在 `read-only --ephemeral` 沙箱内独立审查 `git diff` 与目标源码，不修改任何文件，按 `Blocker / Major / Minor` 分级输出审阅意见。

---

## 模型与推理强度配置（无需修改技能）

通过 [scripts/codex-run.mjs](./scripts/codex-run.mjs) 与 [codex-exec.config.json](./codex-exec.config.json) 支持**三层优先级配置（从高到低）**：

1. **会话内动态指定（最高优先级，仅当前会话生效）**：
   - 当本会话**首次**触发 `codex-exec` 派单且用户未预先说明模型/强度/Fast 模式时（默认 `askPerSession: true`）：先简短询问或用选项确认本次会话的实施/审阅配置（模型、推理强度、是否开 Fast 模式，默认推荐即配置文件值），确认后**在本次会话全程沿用**，后续不再重复询问。
   - 若用户已在消息中明确指定（例如「本次用默认值」或「这次实施用 astra、强度 high、开 fast」），直接按用户指定执行，不再追问。
   - 会话中途用户随时可口头切换，后续新派单立即生效；但**同一条 `resume` 返工会话必须沿用该会话创建时的模型与推理档位**（避免 GPT-6.2 因中途切档位触发 prefix edit 丢失推理上下文）。
2. **外部配置文件（持久默认）**：
   - 位置：[codex-exec.config.json](./codex-exec.config.json)（也可用环境变量 `CODEX_EXEC_CONFIG` 或 `--config-file` 指定）。
   - 当前默认配置：
     - `impl`：`gpt-6.2-sol` + `ultra` + `fast: true` + `workspace-write`
     - `review`：`gpt-6.2-astra` + `ultra` + `fast: true` + `read-only` + `--ephemeral`
     - `askPerSession`：`true`（改为 `false` 则静默直接走默认，不再首轮询问）
   - 随时可运行 `node <本技能目录>/scripts/codex-run.mjs --show-config` 查看当前生效配置。
3. **脚本内置兜底**：仅在配置文件缺失时生效，默认回退为保守档位（`impl`: `gpt-6.2-sol`、`review`: `gpt-6.2-astra`，推理强度均为 `high`，`fast: false`）。

---

## 标准工作流

### 1. 准备实施工单（沙箱内完成）

将 UTF-8 Markdown 工单写入 `<Artifact Directory Path>/scratch/codex-impl-task.md`，内容应简明具体：

- **任务目标**：要实现的行为变化或要修复的具体问题。
- **修改范围与禁区**：明确指出目标文件路径、参考文件，以及禁止触碰的文件或目录。
- **工程约束提醒**：摘出当前仓库最容易踩坑的硬规则（例如导入路径层级、组件导入方式、分支约束、禁止产生无关编辑器噪音等）。
- **交付边界**：要求 Codex 完成后输出改动摘要与自测结果；**默认明确要求不要自行执行 `git commit` / `git push` / 切分支**，留待审阅与验收通过后再处理。

### 2. 派单给实施角色（`--role impl`）

使用固定命令前缀调用 `scripts/codex-run.mjs`（保持 `node <codex-run.mjs路径>` 前缀一致，便于用户一次勾选「始终允许」后自动放行）。如本次会话覆盖了模型或强度，显式传入 `-m <model> --effort <level>`：

```powershell
# 使用配置默认（gpt-6.2-sol + ultra + workspace-write）
node <本技能目录>/scripts/codex-run.mjs --role impl -o <Artifact Directory Path>/scratch/codex-impl-last.md --prompt-file <Artifact Directory Path>/scratch/codex-impl-task.md

# 若本次会话临时指定了其他模型、档位或开启 Fast 模式（--fast / --no-fast）
node <本技能目录>/scripts/codex-run.mjs --role impl -m gpt-6.2-astra --effort high --fast -o <Artifact Directory Path>/scratch/codex-impl-last.md --prompt-file <Artifact Directory Path>/scratch/codex-impl-task.md
```

**调用注意事项**：
- `codex` 需要读取本机 `~/.codex` 目录并联网请求模型：先按常规沙箱规则执行，若因沙箱边界报 `config.toml` 拒绝访问（退出码 `1`/`3`）或网络错误，立即用 `BypassSandbox: true` 重试（保持 `toolSummary` 完全一致）。
- 建议设置 `WaitMsBeforeAsync: 10000` 与 `NotificationTimeoutSeconds: 180`（复杂任务可设 `300`），转后台后等待完成通知，不要轮询。
- 记录日志开头的 `session id: <UUID>`，后续返工直接续接。

### 3. 派单给独立审阅角色（`--role review`）

实施完成后，先快速看一眼 `git status -s` 确认改动落盘，再将审阅工单写入 `<Artifact Directory Path>/scratch/codex-review-task.md`（写明需求目标、验收标准、需核查的文件清单与 `git diff` 范围，要求输出 `Blocker / Major / Minor` 分级结论及精确行号/复现路径）：

```powershell
# 使用配置默认（gpt-6.2-astra + ultra + read-only + --ephemeral）
node <本技能目录>/scripts/codex-run.mjs --role review -o <Artifact Directory Path>/scratch/codex-review-last.md --prompt-file <Artifact Directory Path>/scratch/codex-review-task.md
```

- **若审阅发现 `Blocker` 或 `Major` 问题**：由当前 Agent 筛选确认问题（过滤误报），将具体修正清单写入 `<Artifact Directory Path>/scratch/codex-rework.md`，用 `resume` 续接实施角色的 `SESSION_ID`（保持与初次实施相同的模型和档位）返工：
  ```powershell
  node <本技能目录>/scripts/codex-run.mjs --role impl resume <SESSION_ID> -o <Artifact Directory Path>/scratch/codex-impl-last.md --prompt-file <Artifact Directory Path>/scratch/codex-rework.md
  ```
  返工完成后，视改动风险再次派单给 `--role review` 复审，直至无阻断项。

### 4. 最终独立验收与交付

审阅通过后，当前 Agent 在本地执行最终验收：

1. **工作区干净度**：执行 `git status -s`，确认只动了预期文件，没有遗留临时文件或无关 `.meta` / 配置噪音。
2. **关键 Diff 复核**：核对 `git diff` 与关键源码，确认符合项目质量红线与所有约束。
3. **运行验证**：按项目要求跑构建、单测、预览验收脚本（如 `node tools/verify-creator.mjs`）或视觉截图自审。
4. **交付汇报**：向用户汇报改动文件清单、审阅要点、验证结果及下一步建议（或按仓库规范与用户指令完成提交）。

---

## 环境自检与故障排查

若不确定本机 `@openai/codex`、原生二进制、登录态或当前配置是否就绪：

```powershell
# 查看当前生效的角色模型与档位配置
node <本技能目录>/scripts/codex-run.mjs --show-config

# 校验 codex.js 入口、--version 与 login status（若沙箱拦截则用 BypassSandbox: true 重试）
node <本技能目录>/scripts/codex-run.mjs --self-check
```

- 若提示未安装：运行 `npm.cmd install -g @openai/codex`。
- 若提示未登录：让用户在终端执行 `codex.cmd login`（装有 Codex Desktop 且已登录时会自动共用 `~/.codex` 登录态）。
