# 提示词工具仓库规则

通用操作遵循全局指令。先读实现、调用方与相邻测试。

## 文档维护

- **更新触发**　**日常开发默认不改文档**；内部重构、性能优化、普通修复和布局调整记入提交或 PR。事实变化时只改负责该事实的唯一入口。
- **用户与契约入口**　安装与使用看 [README](README.md)，迁移、导入损失和授权看[资产交换](docs/asset-transfer.md)。公开契约用类型、校验、目录与示例表达，模块编写看[随包技能](skills/dsh-module/SKILL.md)。
- **长期架构决策**　决策变化、术语新增或冲突时，对照实现和公开契约核实。无法从实现推导的长期取舍、所有权与安全边界在[架构决策](docs/adr/architecture.md)中就地修订。**不另建术语表或编号 ADR**，历史留在 Git。
- **发布说明**　仅发版时整理 [CHANGELOG](CHANGELOG.md)。发版、重试或核验前先读[发布手册](D:/AI/workspase/.ai-memory/03_Knowledge/dsh-plugin-prompt-tool/dsh-plugin-prompt-tool发布手册.md)。
- **不维护项**　不重复维护字段表、实现手册、架构图或截图。PRODUCT、DESIGN 与 `.impeccable/` 仅作设计工具输入。

## 实现与安全

### 宿主适配与装配

- **入口与生命周期**　`src/index.ts` 只编排和适配。`inject` 用字符串数组，晚到或可选服务用 `ctx.inject([...], callback)` 等待。监听、工具、watcher 和方法改写由 `ctx.effect` 或 disposer 释放，**重挂前撤旧**。
- **宿主契约与依赖**　宿主契约查 `D:\AI\GitHub\deepseek-harness`，**只依赖已发布官方包与安装类型**。相对 TS 导入保留扩展名，纯类型用 `import type`。升级核对变更记录、迁移说明和锁文件，说明兼容风险，独立依赖分别验证。
- **预设、服务与组合**　预设归 `agentPresets`。动态等待 `webServer`，`ensureWebSurface()` **保持只读**。安装与 profile 走官方插件管理，插件不改 manifest 或包链接，不分发预设。组合只用本地来源，不重复声明官方工具，修改前查模块技能。
- **ST 转换与通道复用**　ST 转换对照 `F:\ai\other\SillyTavern`。技能、ST、角色卡、世界书和自定义工具复用 provider、host 工厂与 `ModuleToolHost.rebuild`，**UI 不另建转换或热装配通道**。

### 存储、权限与产物

- **模块读写与写盘范围**　按[具名规则文件与恢复](docs/adr/architecture.md#具名规则文件与恢复)读写模块。YAML 用 Document API 保留注释和未知字段，安装先完整暂存再原子交换。**系统目录只读**；默认只写 `DSH_HOME` 内本插件的状态、生成目录和指令策略，不物化共享引擎或写指纹。
- **用户指令授权**　写用户指令**须授权**，复核当前会话白名单、真实路径和版本，只替换目标文件并保留未知改动。**正文不进模块、settings、生成目录或策略**。
- **Bridge 与配置安全**　Bridge 复用 `bridge-transaction.ts`，保留回环、Host、Origin 和端口、载荷形状与容量检查；写前复核主语、权限、身份与版本。`settings` 只放部署配置，描述符不含凭据或大文本。
- **生成产物**　`lib/` 经脚本生成，**不手改、不提交**；`engine/vendor/yaml/` 经 `sync:yaml` 生成，不手改、删除或忽略，按任务范围提交。

## 验收

### 门禁与测试

- **基础门禁**　代码改动须通过 `pnpm --dir "$Repo" <script>` 的 `typecheck`、`lint`、完整 `test` 和 `build`。若 `test` 已成功执行 `build` 且构建输入未变，无需重复构建。仅文档改动核对差异、链接、路径和命令。
- **测试新增准入**　复用现有用例、`verify:host` 和 `verify:pack`。新增测试先说明核心故障、数据丢失或越权风险及现有缺口；**先复现再加最小公共行为断言**，不固定内置模块、文案、源码或 DOM 结构。
- **隔离与维护**　使用 Node 原生 runner、已声明依赖和自建夹具，隔离临时目录及 `DSH_HOME`，不依赖用户数据或开发机环境。**未经授权不加框架**，专项探针不常驻。删除功能同步清理失效用例和夹具，评审测试报告文件、用例、体积和覆盖取舍。

### 性能、界面与现役服务

- **性能实测**　流式、pre-step、历史检索与投影、宿主调用、UI 刷新在实施与审查时按 `benchmark-checklist` 同输入、规模和环境交替实测（含跳过路径），区分局部与端到端收益。普通追加保留增量与帧调度，仅重建时全量重放；全量 `describe`、模型发现等进入首屏、切换或写后刷新前须实测，检查扫描、调用、写入、通知、耗时与结果。
- **缓存约束**　缓存须限定容量和失效条件，覆盖切换、替换与释放，**命中仍核验授权和版本**。
- **界面与客户端验证**　网页和客户端以隔离 headless、独立 profile、随机端口核对宽屏及真实窄容器截图，验证键盘、焦点、错误、滚动与减少动态效果。菜单用原生按下与抬起，桌面专属行为用目标版本验证。**禁抢焦点、注入前台键鼠或为截图安装软件**。
- **现役服务隔离**　**不停止或重启现有 dsh、dsh web，不抢端口**。可刷新、只读探测，或用临时 `DSH_HOME` 和随机端口启动隔离实例。

## 任务与交付

### 授权、规划与工单

- **自主决策范围**　授权内自主决定规格、Map、拆票、依赖、实施、验收、审查修复、PR 和合并。技能要求拍板时依需求和证据决定，用户保留的决定或暂停点除外。实施前明确范围、可测行为和逐项验收证据。接口与接缝设计用 `codebase-design`。
- **改造分级**　新增或删除公开接口、Bridge 端点、页面或模块目录，或删除子系统、依赖、用户可见功能，均属大型改造。改变公开契约、授权边界、数据写入或恢复约定、跨组件生命周期，或需按依赖分阶段实施的，同样按大型改造处理。跨至少 3 个 `src/` 子目录或改至少 10 个文件时复核上述风险和依赖。
- **实施流程**　普通任务直接实施。大型改造目标未定时用 `grilling` 自查，跨会话用 `wayfinder` 把决定记回 Map。目标明确后用 `to-spec` 发规格，`to-tickets` 拆票建依赖，依序 `implement`。
- **需求跟踪与标签**　用 [GitHub Issues](https://github.com/Czerror/dsh-plugin-prompt-tool/issues) 跟踪需求，首次建票用 `gh repo view --json nameWithOwner` 核对仓库。Map 和决策子票**仅用 `wayfinder:*` 标签**；普通票类别选 `bug` 或 `enhancement`，状态选 `needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix` 之一，可实施的规格和子票用 `ready-for-agent`。
- **依赖、认领与关票**　优先用原生父子和阻塞关系，原生关联不可用才在正文声明；**无未关闭阻塞再认领**。先评论结论再关票；决定变化以实际角色（**架构师**、**评审者**、**工程师**）首行加粗署名追加原因。
- **资料与交接**　需留存的验证资料、交接和计划统一放在主工作区的 `.scratch/`。按[交接与计划](D:/AI/workspase/.ai-memory/05_Templates/README.md#交接与计划)选择模板，默认四段短交接，仅在用户明确指定时使用 PLAN。交接和计划在 `.scratch/plan/` 沿用同一任务记录，完成后归入 `.scratch/archive/` 并登记索引。

### 分支、审查与合入

- **分支与工作树**　主目录固定 `dev`。fetch 后从 `origin/dev` 建 `feat/`、`fix/`、`refactor/` 或 `chore/` 分支，默认使用 `D:\AI\workspase\_temp\<任务唯一名>\worktree`。只暂存本次文件，按逻辑单元创建中文 Conventional Commit。
- **双轴审查**　提交后确认任务工作树干净。fetch 后固定与最新 `origin/dev` 的 merge-base 为 `$Base`。对同一完整差异执行 `git -C "$Repo" diff --check "$Base" HEAD` 和 `code-review` 双轴审查。结合调用方、防护与测试报告位置、触发条件、影响、基线归属和阻塞依据。结构建议给维护影响与最小调整。**复验复审至差异检查通过、两轴无阻塞**，分别报告结论及未采纳理由。
- **PR 与同步**　推送任务分支，经目标为 `dev` 的 PR 交付（可先开草稿）；验证与审查通过后以 Merge Commit 合并，回读 PR 和远端包含关系。共享分支用 `merge origin/dev` 同步，**不改写历史或直接推 `dev`**。同步、解冲突及复审后改动须重新验证和复审。
- **合入后收尾**　确认提交已合入且远端任务分支无新增提交后保存资料，保留长期与备份分支。回主目录 fetch 并 `git -C "$Repo" merge --ff-only --no-overwrite-ignore origin/dev`。按全局护栏移除干净的任务 worktree，再删远端及本地任务分支。核对并报告验证、分支、SHA、PR、保留项及重启、重新链接或重建要求；**失败保留未完成现场**。

### 切换、撤销与发版

- **切换与工作区保护**　切换已有分支用 `git -C "$Repo" switch --no-overwrite-ignore <目标>`，冲突先备份核对。**禁 `reset --hard`、`clean`**；取消暂存用 `git restore --staged`，撤销本轮改动用重新编辑，覆盖工作区须用户明确要求。指令以当前分支为准，保留用户改动和有意删除；仅分支缺失、任务明确需要且[备份](D:/AI/workspase/.ai-memory/04_Projects/dsh-plugin-prompt-tool/)相符时恢复。
- **长期分支与版本号**　`main` 仅发版时从 `dev` 快进，`archive/beta` 只作参照。大重构升次版本并清零补丁，小改升补丁，主版本仅用户指定时递增并清零其余位。
