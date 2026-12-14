# 提示词工具仓库规则

通用操作遵循全局指令。先读实现、调用方与相邻测试。

## 文档维护

- **更新触发**　**日常开发默认不改文档**；内部重构、性能优化、普通修复和布局调整记入提交或 PR。事实变化时只改负责该事实的唯一入口。
- **用户与契约入口**　安装与使用看 [README](README.md)，迁移、导入损失和授权看[资产交换](docs/asset-transfer.md)。公开契约用类型、校验、目录与示例表达，模块编写看[随包技能](skills/dsh-module/SKILL.md)。
- **长期架构决策**　决策变化、术语新增或冲突时，对照实现和公开契约核实。无法从实现推导的长期取舍、所有权与安全边界在[架构决策](docs/adr/architecture.md)中就地修订。**不另建术语表或编号 ADR**，历史留在 Git。
- **发布说明**　仅发版时整理 [CHANGELOG](CHANGELOG.md)。发版、重试或核验前先读本地知识库中的本项目发布手册，并对照 [.github/workflows/publish.yml](.github/workflows/publish.yml) 与 [release.yml](.github/workflows/release.yml)。
- **不维护项**　不重复维护字段表、实现手册、架构图或截图。PRODUCT、DESIGN 与 `.impeccable/` 仅作设计工具输入。

## 实现与安全

### 宿主适配与装配

- **入口与生命周期**　`src/index.ts` 只编排和适配。`inject` 用字符串数组，晚到或可选服务用 `ctx.inject([...], callback)` 等待。监听、工具、watcher 和方法改写由 `ctx.effect` 或 disposer 释放，**重挂前撤旧**。
- **宿主契约与依赖**　宿主契约查 `deepseek-harness` 对应版本的源码，**只依赖已发布官方包与安装类型**。相对 TS 导入保留扩展名，纯类型用 `import type`。升级核对变更记录、迁移说明和锁文件，说明兼容风险，独立依赖分别验证。
- **预设、服务与组合**　预设归 `agentPresets`。动态等待 `webServer`，`ensureWebSurface()` **保持只读**。安装与 profile 走官方插件管理，插件不改 manifest 或包链接，不分发预设。组合只用本地来源，不重复声明官方工具，修改前查模块技能。
- **ST 转换与通道复用**　ST 转换对照 SillyTavern 源码。技能、ST、角色卡、世界书和自定义工具复用 provider、host 工厂与 `ModuleToolHost.rebuild`，**UI 不另建转换或热装配通道**。

### 存储、权限与产物

- **模块读写与写盘范围**　按[具名规则文件与恢复](docs/adr/architecture.md#具名规则文件与恢复)读写模块。YAML 用 Document API 保留注释和未知字段，安装先完整暂存再原子交换。**系统目录只读**；默认只写 `DSH_HOME` 内本插件的状态、生成目录和指令策略，不物化共享引擎或写指纹。
- **用户指令授权**　写用户指令**须授权**，复核当前会话白名单、真实路径和版本，只替换目标文件并保留未知改动。**正文不进模块、settings、生成目录或策略**。
- **Bridge 与配置安全**　Bridge 复用 `bridge-transaction.ts`，保留回环、Host、Origin 和端口、载荷形状与容量检查；写前复核主语、权限、身份与版本。`settings` 只放部署配置，描述符不含凭据或大文本。
- **生成产物**　`lib/` 经脚本生成，**不手改、不提交**；`engine/vendor/yaml/` 经 `sync:yaml` 生成，不手改、删除或忽略，按任务范围提交。

## 验收

### 门禁与测试

- **门禁脚本**　封板门禁使用 `pnpm --dir "$Repo" <script>` 执行 `typecheck`、`lint`、完整 `test`（或 `verify:ci`）与 `build`；分阶段验证节奏与结果复用遵循 `dev-workflow`。
- **测试新增准入**　复用现有用例、`verify:host` 和 `verify:pack`。新增测试先说明核心故障、数据丢失或越权风险及现有缺口；**先复现再加最小公共行为断言**，不固定内置模块、文案、源码或 DOM 结构。
- **隔离与维护**　使用 Node 原生 runner、已声明依赖和自建夹具，隔离临时目录及 `DSH_HOME`，不依赖用户数据或开发机环境。**未经授权不加框架**，专项探针不常驻。删除功能同步清理失效用例和夹具，评审测试报告文件、用例、体积和覆盖取舍。

### 性能、界面与现役服务

- **性能热路径**　流式、pre-step、历史检索与投影、宿主调用、UI 刷新属性能热路径（封板前按 `dev-workflow` 实测）。普通追加保留增量与帧调度，仅重建时全量重放；全量 `describe`、模型发现等进入首屏、切换或写后刷新前须实测，检查扫描、调用、写入、通知、耗时与结果。
- **缓存约束**　缓存须限定容量和失效条件，覆盖切换、替换与释放，**命中仍核验授权和版本**。
- **界面验收参数**　网页与客户端改动按 `dev-workflow` 隔离实拍宽屏及真实窄容器（随机端口、独立 profile），验证键盘、焦点、错误、滚动与减少动态效果；菜单用原生按下与抬起，桌面专属行为用目标版本验证。
- **现役服务隔离**　**不停止或重启现有 dsh、dsh web，不抢端口**。可刷新、只读探测，或用临时 `DSH_HOME` 和随机端口启动隔离实例。

## 任务与交付

- **流程入口**　开工建分支与 worktree、大型改造规划拆票、提 PR 前双轴审查、封板门禁、PR 合入收尾或发版，按阶段读取 `dev-workflow` 技能执行。
- **不可逆红线**　主目录固定 `dev`，所有改动在任务独占临时目录的独立 worktree 中完成；**禁 `reset --hard`、`clean` 和直推 `dev`/`main`**。
- **改造分级参数**　新增或删除公开接口、Bridge 端点、页面、模块目录、子系统、依赖或用户可见功能，均属本仓大型改造；跨至少 3 个 `src/` 子目录或改至少 10 个文件时复核风险与依赖。
- **工单与标签参数**　工单使用 [GitHub Issues](https://github.com/Czerror/dsh-plugin-prompt-tool/issues)；Map 和决策子票**仅用 `wayfinder:*` 标签**；普通票类别选 `bug` 或 `enhancement`，状态选 `needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix` 之一（可实施票用 `ready-for-agent`）；决定变化以实际角色（**架构师**、**评审者**、**工程师**）首行加粗署名追加原因。
- **分支、合入与发版参数**　`main` 兼容上游 DSH RC 发布版（发版时从 `dev` 快进），`dev` 跟进上游 DSH alpha 实验版，`archive/beta` 只作参照。PR 目标为 `dev` 且以 Merge Commit 合入；**代码改动合入快进后在主目录直接执行一次 `pnpm build`**（仅文档改动免构建）。版本号按大重构 `+0.1.0`（清零补丁）、小改 `+0.0.1` 递增，主版本仅用户指定时递增并清零其余位。
