# dsh-plugin-prompt-tool 仓库规则

项目是位置、时机与受众可配置的注入引擎。此处只保留项目约定；通用操作遵循全局指令。

## 按需查文档

先读目标代码、调用方和相邻测试。涉及下表契约、需判断架构边界，或代码和测试无法解释约定时，按需查阅相关章节、必要上下文和交叉链接。同一任务只在文档更新或切入新主题时补读，技能到对应步骤再加载。

| 当前问题 | 查阅入口 |
| --- | --- |
| 客户端分层、画布、状态、Bridge、控件或 UI 验收 | [UI 架构与专题](docs/ui-architecture.md) |
| 模块定义、具名规则文件或迁移 | [参数架构与专题](docs/architecture-params.md) |
| 变量空值、作用域、模板求值或赋值 | [变量与模板事务](docs/subsystems/variables.md) |
| 引擎、晋升、PTC、插入点、组合来源或重建契约 | [引擎复用](docs/engine-reuse.md)；编辑组合声明时查 [dsh-module](skills/dsh-module/SKILL.md) 的对应规则 |
| SillyTavern、角色卡或世界书转换契约 | 在 `F:\ai\other\SillyTavern` 定位相关 API/实现，结合 [转换约定](docs/SillyTavern.md) 的对应部分 |
| 宿主 API、Cordis 生命周期、Settings、Slot 或官方预设契约 | 在 `D:\AI\GitHub\deepseek-harness` 定位相关服务、类型或文档 |
| 创建、读取或推进 [GitHub 上的 Issue、Spec、Map 或子票](https://github.com/Czerror/dsh-plugin-prompt-tool/issues) | [Issue tracker](docs/agents/issue-tracker.md)；仅改 triage 分类/状态时查 [标签规则](docs/agents/triage-labels.md) |
| 新增或修改领域词汇、ADR，或术语/决策有冲突 | [Domain docs](docs/agents/domain.md)，只查相关术语与 ADR |
| 维护框架文档 | [维护架构文档](docs/agents/domain.md#维护架构文档) |
| 需要跨会话状态账本 | [PLAN 格式](docs/agents/plan-format.md)，记录到 `.scratch/plan/`；普通任务不建 PLAN |
| 发版、同版本重试或核验 npm / GitHub Release | 先读[发布手册](D:/AI/workspase/.ai-memory/03_Knowledge/dsh-plugin-prompt-tool/dsh-plugin-prompt-tool发布手册.md)，按远端发布状态选择步骤 |

## 环境与验证

代码变更的交付条件：`pnpm --dir "$Repo" <script>` 的 `typecheck`、`lint`、完整 `test`、`build`，以及 `git -C "$Repo" diff --check` 全部通过。命令以 `package.json` 为准。

只改文档：执行 `git -C "$Repo" diff --check`，核对本次修改涉及的路径、链接和命令；不跑产品测试或构建。

### 后台 UI 截图验收

网页和客户端界面默认用后台隔离的 headless 浏览器截图验收。禁止为截图激活桌面窗口、抢焦点或向前台注入系统键鼠输入，不为截图另装软件。隔离环境与截图核对步骤见 [浏览器验收](docs/subsystems/ui-controls.md#浏览器验收)。

### 测试准入

常驻套件覆盖少量核心行为与真实安装冒烟。新增测试先说明会防住哪种核心功能故障、数据丢失或权限越界，以及现有检查为何抓不到。

模块机制使用最小自建夹具，不固定内置模块的行为。增改或评审测试，以及删除或替换功能时，按[测试准入](docs/agents/verification.md#测试准入)核对覆盖、隔离和清理要求。

## 仓库级硬约束

### 入口与生命周期

- `src/index.ts` 只做编排和宿主适配，细节归 host/runtime/client/shared。`inject` 只用字符串数组，可选或晚到服务通过 `ctx.inject([...], callback)` 等待。
- `agentPresets` 负责官方会话预设切换与同步；动态等待 `webServer`，`ensureWebSurface()` 只读诊断。安装/profile 装配走官方插件管理流程，插件不改 manifest 或包链接。
- 监听器、工具、watcher 和动态服务归 `ctx.effect` 或 disposer，重挂前释放旧实例。
- 只依赖已发布官方包和 `node_modules` 类型；相对 TypeScript import 保留扩展名，纯类型用 `import type`。
- **依赖升级**：升级时核对 changelog、迁移说明与 lockfile 差异，说明影响本项目的行为变化及兼容风险；无关依赖分别验证，相关依赖可成组处理。
- Skills、SillyTavern、角色卡、世界书及自定义工具复用既有 provider、host 工厂和 `ModuleToolHost.rebuild`，UI 不另建转换或热装配通道。
- 源码变更通过 package scripts 生成产物：`lib/` 已忽略，不手改、不提交；`engine/vendor/yaml/` 由 `sync:yaml` 生成，是版本化快照，按任务范围提交，不手改、不删除、不忽略。
- 插件不分发预设；`engine/compositions/` 仅本地来源，官方工具由会话原预设提供，模块不重复声明。

### 性能约束

修改流式事件、pre-step、历史检索/投影、宿主调用或 UI 刷新路径时，实施与审查均用相同输入、规模和环境对比修改前后，按 [性能验证](docs/agents/verification.md#性能验证) 检查受影响路径并记录证据。

### 配置、写盘与安全

- 已安装模块按 [ADR-0017](docs/adr/0017-named-rule-files.md) 读写 `rules/`。仅整个目录缺失时从根 `module.yml` 恢复。settings 只承载部署配置，复杂数据和大文本走文件或 loopback bridge。
- YAML 用 Document API 保留注释与未知字段；写盘先完整生成临时目录再原子 rename，system 目录只读。
- 默认只写 `DSH_HOME` 下本插件拥有的状态、生成目录和指令策略文件，不清理其他用户或官方文件。共享引擎由插件包提供，不物化 `.engine/`，不写引擎指纹。
- 预设行为、指令正文、指令策略分别拥有。AGENTS.md、CLAUDE.md 及 `.local` 变体是用户文件；仅用户授权、当前会话上下文白名单命中且版本校验通过时，替换目标文件本身。保留未知改动，官方/只读目录不写；正文不复制进 module.yml、settings、生成目录或策略文件。
- Bridge 端点通过 `bridge-transaction.ts` 的现有事务守卫注册，secrets、token 和大文本不进 settings descriptor。变更顺序、同步范围与校验规则见 [Settings Bridge 契约](docs/subsystems/ui-bridge.md)。

### 变更流程

**自主决策**　在用户授权的任务范围内，代理自行决定方案、Spec、Map、拆票与依赖、实施顺序、验收、审查修复及 PR 创建与合并。技能要求用户选择或批准时，代理依据需求、仓库约定和验证结果作出决定并继续执行，无需询问用户。用户明确要求暂停或亲自决定的事项除外。

实施前加载 `chief-of-staff` 协调子代理，明确问题与范围，为每项验收条件指定可核对的行为、产物或检查结果。按下列分流确定实施路径，再按 [Git 与交付](#git-与交付) 执行至收尾。知识沉淀按全局记忆规则复用现有 `.ai-memory`。

**大型改造**：新增/删除公开接口、桥端点、页面或模块目录；跨 ≥3 个 `src/` 子目录或改 ≥10 个文件；删除子系统、依赖或用户可见功能。任一命中：

- **目标明确**　核对问题、验收标准和至少一条可测行为后，用 `to-spec` 发布 GitHub 规格 Issue，再用 `to-tickets` 拆票并建立依赖，按依赖顺序逐票 `implement`。
- **目标未定**　根据需求和现有实现确定边界，必要时用 `grilling` 逐项自查。跨会话时用 `wayfinder` 建立 Map，逐张解决并关闭决策票，把结论记回 Map。边界明确后按改动规模分流。

**普通任务**：未触发上述条件的单会话任务，按目标和验收条件直接实施。

新术语/ADR 用 `domain-modeling`，结论落本次规格或票据，只有新增术语才更新 `GLOSSARY.md`；涉及模块接口或接缝设计时用 `codebase-design`。

## 运行中的 DSH 服务

当前 dsh / dsh web 不停止、不重启、不终止、不抢端口。装配变化需重启时，在交付中说明，由用户决定。

允许刷新页面、只读 HTTP 探测，或用隔离 `DSH_HOME` 与随机端口启动独立 smoke 环境。

## Git 与交付

主工作区固定在集成线 `dev`；`main` 仅发版（npm publish + tag + Release）时从 `dev` 快进同步，`archive/beta` 只作旧线参照。

**发布版本号**：采用 `主版本号.次版本号.补丁号`。大型重构 `+0.1.0`（次版本号加 1，补丁号归零）；小型改造 `+0.0.1`（补丁号加 1）；主版本号仅由用户明确指定 `+1`，递增时次版本号和补丁号归零。

1. **开工**：fetch 后从 `origin/dev` 创建 `feat/`、`fix/`、`refactor/` 或 `chore/` 任务分支，默认在 `D:\AI\workspase\_temp\<任务唯一名>\worktree` 建独立 worktree，并将 `$Repo` 指向它。
2. **开发与验证**：按选定路径实施；行为变化同步 README 或契约文档，只记录稳定行为。交付前同步 `CHANGELOG.md`，记录本次变更及用户影响，并随任务提交；未发布内容记入 `Unreleased`，发版时归入对应版本与日期。完成 [环境与验证](#环境与验证) 要求，核对 diff，仅暂存本次文件，按逻辑单元创建中文 Conventional Commit。可先推送任务分支并开草稿 PR。
3. **双轴审查**　fetch 后，以任务分支与最新 `origin/dev` 的 merge-base SHA 为固定点，按 `code-review` 审查完整差异。代理核实问题，自行决定修复范围和方案，按收益和风险取舍建议。修复后重跑相关验证并复审，直至两轴阻塞项清零。汇报两轴结论和未采纳建议的理由。审查者遵循以下要求：

   - **证据**：报告缺陷前结合调用方、防护条件与现有测试核实触发路径；每项注明位置、触发条件和影响，区分本次回归与基线既有问题。
   - **分级**：每项发现标注阻塞或建议。阻塞项说明违反的规范、规格或可证实风险；结构意见说明具体维护影响，并给出最小调整方案。写法偏好列为建议。

4. **PR 合并**：任务分支推到 origin，必须通过目标为 `dev` 的 PR 交付。验证与双轴审查均通过后，以 **Merge Commit**（`--no-ff`，不用 squash/rebase merge）合入；读回远端，确认 PR 已合入 `dev`，合并 SHA 已包含在远端 `dev`。
5. **收尾**：逐一核对本任务创建的分支与 worktree，确认提交全部合入且远端无新增任务提交，保存需保留的本地资料。将 `$Repo` 指回主工作区，fetch 后用 `git -C "$Repo" merge --ff-only --no-overwrite-ignore origin/dev` 同步 `dev`。成功后按全局临时 worktree 流程逐一移除，再删对应远程和本地任务分支，保留长期与备份分支。确认清理结果后，报告改动、验证、任务分支、提交 SHA、PR 与合并状态；有保留项说明原因，标注需用户重启 DSH、重新链接 profile 或重建预设的事项。

- **本地资料**：验证、实验和研究资料放在 `.scratch/`。Git 跟踪的指令文档以当前分支版本为准；恢复前检查工作树状态并保留有意删除和用户改动。仅当当前分支没有对应版本、本次上下文明确要求该文件存在，且项目备份与本次上下文相符时，才从[项目备份](D:/AI/workspase/.ai-memory/04_Projects/dsh-plugin-prompt-tool/)恢复。
- **同步基线**：共享或已推送的任务分支用 `merge origin/dev` 更新，不改写历史；同步、解冲突或审查后再改代码，须重跑相关验证、复核受影响部分再合入。
- **失败处理**：推送、建 PR、合并、主目录快进或清理失败时，保留未完成部分的分支、提交和现场，报告失败阶段；不直接推 `dev`。
- **安全切换**：确需切换已有分支时用 `git -C "$Repo" switch --no-overwrite-ignore <目标分支>`；覆盖冲突先备份并核对，保留保护参数，不强制切换。
- 保留用户改动和历史，不执行 reset --hard、clean；撤销本轮改动用重新编辑，取消暂存用 `git restore --staged`；仅用户明确要求时才用 checkout/restore 覆盖工作区。
