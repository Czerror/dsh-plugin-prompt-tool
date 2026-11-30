# dsh-plugin-prompt-tool 仓库规则

项目是位置、时机与受众可配置的注入引擎。此处只保留项目约定；通用操作遵循全局指令。

## 按需查文档

先读目标代码、调用方和相邻测试。涉及下表契约、需决定架构边界，或现有代码与测试不能解释约定时，再查对应文档；仅修改实现、文案或样式细节，不因目录命中而整篇预读。

先用标题或关键词定位，再读相关章节及必要上下文；同任务复用已读内容，仅在文档变化或切入新主题时补读。文档中的交叉链接也只按当前问题展开，技能只在进入相应步骤时加载。

| 当前问题 | 查阅入口 |
| --- | --- |
| 客户端分层、画布、状态、Bridge、控件或 UI 验收 | [UI 架构与专题](docs/ui-architecture.md) |
| module.yml、预设存储、writePreset 或迁移 | [参数架构与专题](docs/architecture-params.md) |
| 变量空值、作用域、模板求值或赋值 | [变量与模板事务](docs/subsystems/variables.md) |
| 引擎、晋升、PTC、插入点、组合来源或重建契约 | [引擎复用](docs/engine-reuse.md)；编辑组合声明时查 [dsh-module](skills/dsh-module/SKILL.md) 的对应规则 |
| SillyTavern、角色卡或世界书转换契约 | 在 `F:\ai\other\SillyTavern` 定位相关 API/实现，结合 [转换约定](docs/SillyTavern.md) 的对应部分 |
| 宿主 API、Cordis 生命周期、Settings、Slot 或官方预设契约 | 在 `D:\AI\GitHub\deepseek-harness` 定位相关服务、类型或文档 |
| 创建、读取或推进 [GitHub 上的 Issue/规格/票据](https://github.com/Czerror/dsh-plugin-prompt-tool/issues) | [Issue tracker](docs/agents/issue-tracker.md)；仅改 triage 分类/状态时查 [标签规则](docs/agents/triage-labels.md) |
| 新增或修改领域词汇、ADR，或术语/决策有冲突 | [Domain docs](docs/agents/domain.md)，只查相关术语与 ADR |
| 需要跨会话状态账本 | [PLAN 格式](docs/agents/plan-format.md)，记录到 `.scratch/plan/`；普通任务不建 PLAN |
| 发版、同版本重试或核验 npm / GitHub Release | 先读[发布手册](D:/AI/workspase/.ai-memory/03_Knowledge/dsh-plugin-prompt-tool/dsh-plugin-prompt-tool发布手册.md)，按远端发布状态选择步骤 |

维护框架文档时，入口说明各子系统怎样协作，按查阅问题链接 `docs/subsystems/` 的权威正文；操作步骤按需独立成页，设计理由归 `docs/adr/`。入口增长时先移回专属细节，再精简。

## 环境与验证

代码变更的交付条件：`pnpm --dir "$Repo" <script>` 的 `typecheck`、`lint`、完整 `test`、`build`，以及 `git -C "$Repo" diff --check` 全部通过。命令以 `package.json` 为准。

只改文档：执行 `git -C "$Repo" diff --check`，核对本次修改涉及的路径、链接和命令；不跑产品测试或构建。

### 后台 UI 截图验收

网页/客户端界面以后台、隔离的 headless 浏览器截图验收为默认方式；交互过程可将真实页面的连续截图合成 GIF。使用独立 profile、随机端口、临时 DSH_HOME 和任务专属 TEMP/TMP；逐张核对桌面与窄容器中的布局、焦点和状态。禁止为截图激活桌面窗口、抢焦点或向前台注入系统键鼠输入，不为截图另装软件。

### 测试准入

常驻套件维持少量核心行为与真实安装冒烟。新增测试先说明会防住哪种核心功能故障、数据丢失或权限越界，以及现有检查为何抓不到；不追求逐功能、逐文件或覆盖率全覆盖。

- 优先复用类型检查、lint、现有核心用例、`verify:host` 与 `verify:pack`。文案、样式、配置清单、机械重命名及低风险可逆改动只做相称检查，不增加常驻测试。
- 确需回归时，先在现有用例复现失败，再补最小断言。保留核心主路径和最关键拒绝/边界；新增变体先合并或替换重复覆盖，不按字段、动作、协议、版本或排列组合扩建矩阵。
- 通过公共接口断言调用方可见行为，期望来自规格或独立样例。类型、导出、字段字典与产物完整性由对应检查负责；源码字符串、UI 文案、DOM/CSS 结构和静态快照不作为常驻测试。
- 内置模块可随时替换或移除，不固定名称、数量、正文、默认规则或具体行为。模块机制使用最小自建夹具；分发检查只对照仓库当前资源验证完整性。
- 使用 Node 内置 runner、项目声明依赖及现有 helper。测试只依赖明确创建的临时目录、临时 `DSH_HOME` 与夹具，不依赖开发机工具、配置、源码 checkout 或真实用户文件。
- 新建测试文件、框架、共享基础设施或扩大矩阵前，先说明现有入口不足及必要范围，取得用户授权。临时复现、性能对比和专项协议/UI 验收放临时目录，验证后清理，不自动晋升为永久测试。
- 删除或替换功能时同步删除失效测试与无用夹具；不保留历史断言和备用测试目录。涉及测试改动的评审报告文件数、用例数和体积增减，说明保留的核心风险及主动放弃的专项覆盖；必要验证通过后停止扩展。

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

修改流式事件、pre-step、历史检索/投影、宿主调用或 UI 刷新路径时，实施与审查均检查：

- **热路径**：先筛会话与事件相关性，再入队、扫描或构造派生数据；无变化时跳过写盘与通知。核对循环、排序和渲染中的重复遍历，复用同批计算结果，避免开销随历史或规则数量平方增长。
- **增量处理**：普通流式追加保留宿主增量路径与帧调度；历史读取按新增部分推进，全量重放限于明确需要重建的情况，并保留恢复、替换和回退语义。
- **宿主与 UI**：接入宿主接口前核对实际扫描、克隆、序列化与 I/O 成本，优先复用已有响应和定向接口；全量 describe、模型发现等重活进入首屏、切换或写后刷新路径前须有实测依据。UI 诊断、隐藏与重复请求行为按 [入口与关闭行为](docs/subsystems/ui-lifecycle.md#入口与关闭行为) 执行。
- **缓存生命周期**：引入缓存或索引时明确失效条件、大小边界与 owner 释放时机；涉及会话历史时覆盖切换、替换及释放。缓存命中仍保留访问时的授权与版本校验。
- **性能验证**：上述路径变更用相同输入、规模与环境对比修改前后，覆盖受影响的大规模或高频路径及应跳过的输入，记录扫描/调用/写入次数与耗时，核对输出、授权与持久化结果符合本次规格。结论注明测量范围与未验证项；隔离探针收益与现场卡顿、重连的因果结论分别举证。专项验证遵循 [测试准入](#测试准入)。

### 配置、写盘与安全

- `module.yml` 是具体预设行为的单一来源；settings 只承载部署轴，复杂数据和大文本走文件或 loopback bridge。
- YAML 用 Document API 保留注释与未知字段；写盘先完整生成临时目录再原子 rename，system 目录只读。
- 默认只写 `DSH_HOME` 下本插件拥有的状态、生成目录和指令策略文件，不清理其他用户或官方文件。共享引擎由插件包提供，不物化 `.engine/`，不写引擎指纹。
- 预设行为、指令正文、指令策略分别拥有。AGENTS.md、CLAUDE.md 及 `.local` 变体是用户文件；仅用户授权、当前会话上下文白名单命中且版本校验通过时，替换目标文件本身。保留未知改动，官方/只读目录不写；正文不复制进 module.yml、settings、生成目录或策略文件。
- bridge 路径/载荷先改 `src/shared/bridge-contract.ts`，再同步 host、client 和契约测试；完成时共享契约、实现及相关调用方一致，相关调用方全部同步。成功/失败统一包装，写入先校验白名单、类型、数值与大小。保留 loopback、Host/Origin 和请求体上限；secrets、token、大文本不进 settings descriptor。

### 变更流程

实施变更前先加载 `chief-of-staff` 协调子代理，确认问题与范围已明确，每项验收条件均能通过行为、产物或检查结果判断是否满足，按下列分流确定实施路径，再进入 [Git 与交付](#git-与交付)，从开工执行至收尾。知识沉淀按全局记忆规则复用现有 `.ai-memory`。

**大型改造**：新增/删除公开接口、桥端点、页面或模块目录；跨 ≥3 个 `src/` 子目录或改 ≥10 个文件；删除子系统、依赖或用户可见功能。任一命中：

- 目标明确：能写出问题、验收标准和至少一条可测行为时，`to-spec` → 用户批准 GitHub 上的规格 Issue → `to-tickets` → 逐票 `implement`。
- 目标未定：先澄清；一次会话装不下时，用 `wayfinder` 逐张解决决策票，全部关闭、边界清楚后交接 `to-spec`。澄清后仍属大型改造的，走目标明确路径。

**普通任务**：未触发上述条件的单会话任务，按目标和验收条件直接实施。

取舍需用户决定时提问；需要系统盘问时用 `grilling`。新术语/ADR 用 `domain-modeling`，结论落本次规格或票据，只有新增术语才更新 `GLOSSARY.md`；涉及模块接口或接缝设计时用 `codebase-design`。

## 运行中的 DSH 服务

当前 dsh / dsh web 不停止、不重启、不终止、不抢端口。装配变化需重启时，在交付中说明，由用户决定。

允许刷新页面、只读 HTTP 探测，或用隔离 `DSH_HOME` 与随机端口启动独立 smoke 环境。

## Git 与交付

主工作区固定在集成线 `dev`；`main` 仅发版（npm publish + tag + Release）时从 `dev` 快进同步，`archive/beta` 只作旧线参照。

**发布版本号**：采用 `主版本号.次版本号.补丁号`。大型重构 `+0.1.0`（次版本号加 1，补丁号归零）；小型改造 `+0.0.1`（补丁号加 1）；主版本号仅由用户明确指定 `+1`，递增时次版本号和补丁号归零。

1. **开工**：fetch 后从 `origin/dev` 创建 `feat/`、`fix/`、`refactor/` 或 `chore/` 任务分支，默认在 `D:\AI\workspase\_temp\<任务唯一名>\worktree` 建独立 worktree，并将 `$Repo` 指向它。共享文档随分支检出。任务需要本地资料时，按下文分类从主工作区逐项接入。
2. **开发与验证**：按选定路径实施；行为变化同步 README 或契约文档，只记录稳定行为。交付前同步 `CHANGELOG.md`，记录本次变更及用户影响，并随任务提交；未发布内容记入 `Unreleased`，发版时归入对应版本与日期。完成 [环境与验证](#环境与验证) 要求，核对 diff，仅暂存本次文件，按逻辑单元创建中文 Conventional Commit。可先推送任务分支并开草稿 PR。
3. **双轴审查**：fetch 后，以任务分支与最新 `origin/dev` 的 merge-base SHA 为固定点，调用 `code-review` 审查任务分支完整差异。Standards 与 Spec 各派一个子代理并行审查，报告分节、不合并不重排。发现问题时由用户指定修复范围。派发时向两个子代理提供以下共同要求：

   - **证据**：报告缺陷前结合调用方、防护条件与现有测试核实触发路径；每项注明位置、触发条件和影响，区分本次回归与基线既有问题。
   - **分级**：每项发现标注阻塞或建议。阻塞项说明违反的规范、规格或可证实风险；结构意见说明具体维护影响，并给出最小调整方案。写法偏好列为建议。

4. **PR 合并**：任务分支推到 origin，必须通过目标为 `dev` 的 PR 交付。验证与双轴审查均通过后，以 **Merge Commit**（`--no-ff`，不用 squash/rebase merge）合入；读回远端，确认 PR 已合入 `dev`，合并 SHA 已包含在远端 `dev`。
5. **收尾**：逐一核对本任务创建的分支与 worktree，确认提交全部合入且远端无新增任务提交，保存需保留的本地资料。将 `$Repo` 指回主工作区，fetch 后用 `git -C "$Repo" merge --ff-only --no-overwrite-ignore origin/dev` 同步 `dev`。成功后按全局临时 worktree 流程逐一移除，再删对应远程和本地任务分支，保留长期与备份分支。确认清理结果后，报告改动、验证、任务分支、提交 SHA、PR 与合并状态；有保留项说明原因，标注需用户重启 DSH、重新链接 profile 或重建预设的事项。

- **线上共享文档**：根目录 `AGENTS.md` 和 `docs/agents/` 下的 `domain.md`、`issue-tracker.md`、`triage-labels.md`、`plan-format.md` 随 Git 跟踪。修改这些文件按任务范围暂存，经 PR 合入 `dev`。
- **本地资料**：根目录可选的 `CLAUDE.md`、`.scratch/` 以及 `docs/agents/workspace.yaml`、`docs/agents/label-colors.yaml` 留在本机。提交前用 `git -C "$Repo" diff --cached --name-only` 核对暂存清单，排除这些路径。
- **同步基线**：共享或已推送的任务分支用 `merge origin/dev` 更新，不改写历史；同步、解冲突或审查后再改代码，须重跑相关验证、复核受影响部分再合入。
- **失败处理**：推送、建 PR、合并、主目录快进或清理失败时，保留未完成部分的分支、提交和现场，报告失败阶段；不直接推 `dev`。
- **指令恢复**：工作区缺少 `AGENTS.md` 时，用 `git -C "$Repo" ls-tree --name-only HEAD -- AGENTS.md` 检查当前提交。无输出表示该分支尚未收录指令，按该分支的正常同步流程处理。已收录时，用 `git -C "$Repo" status --short -- AGENTS.md` 核对删除与暂存状态，并用 `git -C "$Repo" show HEAD:AGENTS.md` 核对提交版本。确认属于误删后，按下文覆盖规则恢复，复查状态并保留已有本地修改。
- **安全切换**：确需切换已有分支时用 `git -C "$Repo" switch --no-overwrite-ignore <目标分支>`；覆盖冲突先备份并核对，保留保护参数，不强制切换。
- 保留用户改动和历史，不执行 reset --hard、clean；撤销本轮改动用重新编辑，取消暂存用 `git restore --staged`；仅用户明确要求时才用 checkout/restore 覆盖工作区。
