# Prompt Tool

**给 [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/)（DSH）的 Agent 添加工具、设置行为规则。** 安装插件后仍可沿用官方会话预设。

- **只加工具**　给 Agent 增加[搜索当前对话](#添加检索能力)的能力，方便找回消息、核对原文。
- **只写规则**　把触发时机（Hook）设在[回合结束前](templates/65-turn-stop.yml)。如果回答里出现“接下来我会”，就提醒 Agent 核对进度，继续处理未完成的任务。
- **组合使用**　用规则过滤完整技能目录，让 Agent 用工具[按需查找和加载技能](modules/skill-surface/module.yml)。

你可以启用现成的**模块**，也可以在可视化**工作台**中组合能力与规则，创建、验证和分享自己的模块。

[English](#english) · [发布记录](https://github.com/Czerror/dsh-plugin-prompt-tool/releases) · [MIT 许可](LICENSE)

## 安装

在 DSH 桌面端或 Web 的插件管理页添加并启用 `dsh-plugin-prompt-tool`，按提示重启。从侧栏打开「提示词工具」。

终端安装需 DSH、Node.js 和 pnpm。核对[版本要求](package.json#L29-L32)，按实际配置名（profile）替换两处 `web`。

```sh
dsh plugin --profile web add dsh-plugin-prompt-tool
dsh --profile web
```

## 试用现成模块

打开「提示词工具 → 模块」，找到「技能面收窄」。**同一套 DSH 安装中的会话共享模块开关。** 可以先查看配置再启用。

1. 在「更多操作 → 配置能力」查看「规则」和「技能搜索」。这里的「规则」表示启用规则引擎。
2. 关闭配置窗口，点击模块名。画布中的规则会过滤完整技能目录，并提示 Agent 何时使用 `skill_search` 和 `skill_load`。
3. 启用模块。只停用这条规则，模块仍提供工具。停用整个模块会撤回它的直接声明，其他模块启用的引用仍然生效。

在 DSH 会话中输入 `/prompt-tool module skill-surface status` 可查看模块状态和规则 ID。

## 创建自己的模块

**从规则开始**　在「规则列表 → 新建规则」打开画布，填写名称和动作，按需添加条件。选择「保存并启用」即可使用，选择「仅保存」则保留为停用规则。首次保存时工作台会创建「我的规则」，之后继续使用。进入可编辑模块后，新规则默认保存到该模块。保存前可以切换目标。

**从工具开始**　选择「模块 → 新建模块 → 自定义模块」。新模块默认停用，已声明规则引擎，尚无具体规则。以下两项可单独使用或组合。

### 添加检索能力

1. 在「更多操作 → 配置能力」中添加「模块检索」。本例选主会话，也可按需提供给子代理。
2. 保存配置并启用模块。再次进入「配置能力」，确认目标 Agent 的「模块检索」显示「已挂载」。

无需写规则。Agent 可以用 `search_sources` 查找消息，再用同一个 `moduleId` 和命中项的 `reference` 调用 `open_reference` 核对原文。

### 试一条规则

熟悉 [Codex Hooks](https://learn.chatgpt.com/docs/hooks) 的读者可以从触发时机入手。在「规则列表 → 内置规则」选择[「示例：匹配后注入」](templates/14-first-turn-anchor.yml)和目标模块。

1. **时机和对象**　保留「前置步骤」`pre-step` 作为 Hook，作用范围选主会话。
2. **条件**　将「用户消息」的匹配词从 `自定义触发词` 改成 `核对原文`。
3. **动作和位置**　在「注入文本」中选「用户消息后」`after-user`，填写正文 `引用之前的消息时，先查找原文，再说明出处。`
4. 启用模块和规则，确认发布成功。若已保存但发布失败，只重试发布。

在新会话中依次发送 `请总结讨论。` 和 `请核对原文。`，这条规则只在第二条消息后插入提示。

![规则在条件成立时向主会话或子代理投递提示](readme/assets/hero.svg)

模板默认按上下文去重。上次提示仍可见时，只改正文不会再次投递。**要重复验证，请另开会话或将「去重方式」改为「当前批次」**（`batch`）。

### 预设系统段

在「调整装配 → 系统段」中，替换、追加、移除和仅保留都可以搜索段名。会话开始前，可选择宿主已注册的段，或手填尚未出现的名称。保存并启用后，新会话首次装配即可匹配。

从会话页或右侧栏打开选择器，可查看当前 Agent 的系统段。点击「原文」查看替换前的内容。依赖具体步骤的段在实际装配后补充，标有「最近一次装配」。列表打开期间可点击刷新。

### 组合已有规则

在「规则列表 → 批量操作 → 组合为模块」勾选规则，输入新模块名称或选择已有模块。保留「停用所选规则在来源模块中的直接执行」勾选项，即可通过组合模块控制这些规则。其他模块仍在引用的规则会继续执行。

在模块的「更多操作 → 管理引用」中添加、启停或移除规则、模块变量、能力和自定义工具。修改来源后，引用方会跟随更新。引用规则沿用原模块的变量。若规则需要「工具查找与解锁」等能力，请同时引用该能力。

给本模块的规则使用外部变量时，可用「本地变量名」区分同名键。写入会更新来源模块的值，一次模板提交只能写一个模块。

### 验证组合效果

在同一模块中启用检索和这条规则。规则负责投递提示，Agent 按需调用工具。

| 要确认什么 | 核对依据 |
| --- | --- |
| 工具是否已挂载 | 工作台「配置能力 → 装配状态」 |
| 规则是否命中并投递提示 | 会话页或右侧栏的「诊断」 |
| 本步是否允许调用 | 本步工具声明、调用限制和 DSH 审批 |
| 工具是否实际调用 | 会话中的工具调用记录 |

编写 YAML 可从[模块示例](module.yml)或[规则模板](templates/)开始。只提供工具可参考 [Git Bash](modules/git-bash/module.yml)，只运行规则可参考 [Caveman](modules/caveman/module.yml)。

## 数据与权限

插件在 DSH 和提供者授权范围内复用或补齐工具。**已挂载不代表本步获准调用。** 新增工具从下一步生效。

工作台主区只列全局指令，会话页和右侧栏还能查看当前本地工作区的指令。修改任何指令文件都须用户授权，正文保存在原文件中。

模块位于 `$DSH_HOME/.prompt-tool/modules/<id>/`，日常编辑写入 `rules/`。**导出不含 `memory.md` 和 `data/`。** 分享前检查规则、变量和附件，覆盖或降级前备份整个模块目录。见[模块交换与迁移](docs/asset-transfer.md)。

### 其他可选能力

- **模块数据**　[读写记录、变量和文件](skills/dsh-module/reference.md#读写模块数据)。同一模块的记录跨项目和会话共享，在「配置能力 → 模块数据」可暂停或恢复记录。旧账本与暂停状态不会自动迁移，升级前先[离线备份](docs/asset-transfer.md#模块记忆升级)。
- **辅助模型任务**　在规则的「成立」分支添加「辅助模型派遣」，选择任务类型并填写提示词，可[处理变量或整理记录](skills/dsh-module/reference.md#辅助模型派遣)。提供方可能与主会话不同，自动任务可能多次调用并产生费用。启用前核对输入和触发条件。[旧版派遣规则需合并](docs/asset-transfer.md#合并旧版辅助模型规则)。

## 版本与升级

项目持续开发中。`main` 跟进 DSH 的 RC 版本，`dev` 跟进 alpha 实验版本。旧版宿主请核对[兼容说明](CHANGELOG.md)。

升级保留用户副本。请移除旧版启动器中的 `dsh-plugin-prompt-tool/early` 预加载项（如有）。旧版总开关已失效，要暂停插件请在 DSH 插件管理页停用。

## English

**Add tools and rules to your DeepSeek Harness (DSH) agent while keeping your official preset.** Build, test and share modules in the visual workbench. A module can add tools, define behavior at a hook, or [combine both](modules/skill-surface/module.yml).

1. **Install** `dsh-plugin-prompt-tool` in the desktop or web plugin manager. Enable it and restart if prompted. For the CLI, check [requirements](package.json#L29-L32) and use the [installation commands](#安装).
2. **Start with a rule** under **Rule list → New rule**. The first save creates **My rules**. To start with tools, choose **Modules → New module → Custom module**. Module switches apply across sessions in the same installation.
3. **Add tools.** Under **Configure capabilities**, add **Module search** for the main session. Save and enable the module. New tools take effect on the next step, subject to DSH and provider permissions.
4. **Add a rule.** Choose the [conditional injection example](templates/14-first-turn-anchor.yml). At the `pre-step` hook, check main-session user messages for `check source`. Set the insertion position to `after-user` and enter a reminder to verify the original text. Enable the rule and module.
5. **Verify.** Send a matching message. Check diagnostics for delivery and the conversation for tool calls. If the previous prompt is still visible, use a new session or choose **Current batch** to test again.

Use **Bulk actions → Combine rules into a module** to reuse existing rules. Under **Manage references**, select individual rules, variables, capabilities or custom tools. The source module can stay off. Writes to referenced variables update the source.

DSH controls approvals. Editing instructions requires permission. [Back up before overwriting](docs/asset-transfer.md). Exports omit `memory.md` and `data/`. Module records span projects and sessions. Enter the prompt directly in each **Dispatch auxiliary model** action. These tasks may send inputs to another provider and incur repeated charges.

## 开发与来源

[五个核心概念与架构决策](docs/adr/architecture.md#不变的架构决策) · [能力目录](src/shared/capabilities/catalog.ts) · [动作目录](src/engine/actions/catalog.ts) · [第三方许可](engine/THIRD_PARTY_LICENSES)

项目使用 TypeScript 开发。在仓库根目录运行 `pnpm install --frozen-lockfile` 和 `pnpm run verify:ci`。本地调试时可在插件管理器中用 `link:` 指向仓库绝对路径。

部分能力参考 [anchored-standard](https://github.com/xiaobright/dsh-anchored-standard)、[router-standard](https://github.com/yjh051108/dsh-router-standard) 与 [super-injector](https://github.com/yjh051108/dsh-super-injector)。相关模块改编自 [Ponytail](https://github.com/DietrichGebert/ponytail)、[Caveman](https://github.com/JuliusBrussee/caveman) 和 [Soul](https://github.com/cyanwell/dsh-agent-soul)。
