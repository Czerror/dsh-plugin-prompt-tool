# dsh-plugin-prompt-tool

[English](#english) · [发布记录](https://github.com/Czerror/dsh-plugin-prompt-tool/releases)

在 [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/) 中保留官方会话预设，用规则控制提示词、工具及会话行为。一条规则可以在特定时机判断条件，分别为主会话或子代理执行动作。一个模块可以包含多条规则和独立能力。

![规则按条件向主会话或子代理投递内容](readme/assets/hero.svg)

## 安装

在桌面端或 Web 的插件管理页添加 `dsh-plugin-prompt-tool`，检查安装结果并启用。按宿主提示重启对应应用或服务。使用 CLI 时，确认 Node.js 和 pnpm 可用，按实际 profile 替换两处 `web`。

```sh
dsh plugin --profile web add dsh-plugin-prompt-tool
dsh --profile web
```

宿主及 Node.js 版本要求见 [package.json](package.json) 的 `engines`。使用旧版宿主时请先核对[兼容与升级说明](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/dev/CHANGELOG.md)。升级时移除启动器中的 `dsh-plugin-prompt-tool/early` 预加载项（如有）。旧版插件内的总开关已失效。要暂停插件，请在 DSH 插件管理中停用。

## 试一条规则

1. 从主区、会话或右侧栏打开「提示词工具」。在「模块」中新建模块，或导入 YAML、JSON、目录、ZIP、SillyTavern 预设、角色卡或世界书。导入前核对目标和转换报告。
2. 在「规则列表」选择「添加内置规则」，再选择规则和目标模块。要让提示跟随真实用户输入，选择前置步骤 `pre-step` 和 `after-user`，填写正文，按需限定主会话或子代理。没有真实用户输入的批次会跳过。
3. 启用目标模块和新添加的规则。
4. 确认保存和发布结果，再发送符合条件的消息。运行诊断，按模块、规则或动作定位画布节点。已写盘但发布失败时重试发布，避免重复提交。

批量启停只影响筛选结果。停用单条规则后，检索等模块能力仍可独立运行。

在「模块」中展开目标模块，打开「配置能力」。选择工具、作用范围和装配策略。首次编辑旧模块时，目录会列出原先自动启用的能力。使用目录的模块需保留「规则」才能运行规则。移除能力会保留定义和参数。

保存后核对各 Agent 的装配状态。默认复用预设已有工具，缺失时尝试补齐。新增工具从下一次捕获的步骤生效。

要在会话面板显示变量，在规则中添加「活动状态」动作，填写活动 ID、状态 ID 和变量键，选择当前会话或全局。每个状态单独一行。变量保存后看板同步更新，缺值时隐藏，数值 0 正常显示。清除动作留空状态 ID 可解除该范围内整个活动的绑定。

要按状态投递提示，选择「活动状态」条件，再配置「注入文本」的时机和去重。其他参与模块默认只能看到活动和状态信息，读取绑定值需要来源动作明确开放。例如，模板求值开启时可用 `{{runtime.get::activity.self.bond.score.value}}` 读取本模块 `bond` 活动的 `score` 状态值。

终端命令每次指定目标。用 `/prompt-tool module <模块ID> status` 查看模块状态，用 `/prompt-tool module <模块ID> config <规则ID> off` 关闭规则。自行编写模块时，从[模块技能](skills/dsh-module/SKILL.md)、[配置示例](templates/)和[引擎源码](src/engine/)核对当前支持的能力。

## 数据与权限

主区只显示全局指令。从会话页或右栏打开工作台，可编辑该会话当前本地工作区的指令、查看可用工具和诊断上下文。规则条件「DSH 预设」匹配宿主当前预设的 ID。

已安装模块位于 `$DSH_HOME/.prompt-tool/modules/<id>/`。日常编辑写入 `rules/`，外部手改后刷新工作台。要更新恢复用的 `module.yml`，请选择「回写 module.yml」或「回写并导出」。

仅整个 `rules/` 缺失时才自动恢复。优先恢复唯一且有效的交换备份，没有备份时才从 `module.yml` 重建。备份无效或有多份时保留现场。单个文件损坏时先备份，再就地修复。

升级保留已安装模块。新版本的内置配置需显式更新用户副本。覆盖导入或降级前备份整个模块目录。导出不含 `memory.md` 和 `data/`，分享前仍须核对规则、变量和附件。用户指令保存在原文件中，编辑需要授权。

## 模块数据

在任意模块的「配置能力」中添加「模块数据」，保存并启用模块。用 `read_data` 和 `write_data` 读写记录、变量和文件。默认操作记录，变量和文件分别指定 `resource: variable` 和 `resource: file`。已有的「模块变量」和「模块文件」仍可独立使用，无需重复添加。见[读写示例](skills/dsh-module/reference.md#读写模块数据)。

同一模块的记忆跨项目、跨会话共享，无需逐个授权会话或来源。在「配置能力 → 模块数据」中可暂停或恢复记录，无需打开会话。暂停期间仍可查询，重新启用模块会保留暂停状态。恢复后不补采暂停期间的消息。

**旧模块需手动更新，旧账本和暂停状态不会自动迁移。** 升级前先[离线备份并核对迁移步骤](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/dev/docs/asset-transfer.md#模块记忆升级)。

### 辅助模型任务

在规则的「成立」分支添加「辅助模型派遣」，直接填写提示词并选择任务类型。每个动作使用自己的提示词。默认使用「设置 → 模型」中的辅助模型和推理等级。原先单独指定的偏好须在「模块辅助模型」重新设置。旧规则见[升级与降级](docs/asset-transfer.md#升级与降级)。

- **模块变量**　开启规则和变量，填写任务名、输入变量和输出变量。默认在主会话用户回合正常结束时检查条件。要定时运行，选择「定时检查」并启用「记忆维护」。模型只收到任务提示词和输入变量文本，结果写入同一模块的输出变量。输入为空时跳过。见[派遣示例](skills/dsh-module/reference.md#辅助模型派遣)。
- **整理记忆**　启用「模块数据」。随包 Soul 默认在主会话待整理记录达到三条时自动分批整理。此时也可用 `write_data` 的 `assist` 手动整理一批，无需凑够三条。加 `full: true` 可分批重审所有有效记录。改为「仅手动」后，手动请求会检查规则条件。若希望不限条数，请移除数量条件。模型不接收关联会话原文。新输入会打断整理，已发布的批次保留。
- **全量整理**　可以对启用的 Soul 说「全量整理记忆」。模型合并重复内容，移除多余、失效或无保留价值的记录。移除后不再召回，账本历史仍可查。其他模块可用[同一调用方式](skills/dsh-module/reference.md#辅助模型派遣)并自定取舍标准。

**自动任务可能多次调用所选模型并产生费用。** 辅助模型提供方可能与主会话不同。启用前核对触发条件和发送内容。输出变量可随模块导出，分享前请检查其值。

[数据交换、转换损失与记忆迁移](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/dev/docs/asset-transfer.md) · [长期架构决策](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/dev/docs/adr/architecture.md)

## English

Use rules to change prompts, tools and session behavior while keeping the official DSH preset. Modules group rules and independent capabilities.

- Expand a module and choose **Configure capabilities** to select tools, audience and settings. Save and check each Agent’s status. The default policy reuses existing tools and supplies missing ones when their dependencies are ready. Changes apply to newly captured steps.
- Check `engines` in [package.json](package.json). [Upgrade notes](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/dev/CHANGELOG.md) cover older hosts. Add `dsh-plugin-prompt-tool` in the plugin manager, enable it, and restart the profile if prompted. For the CLI, use the [installation commands](#安装) with your profile name.
- Open **Prompt Tool**. Create or import a module, review the preview, and add a built-in rule. Choose `pre-step` and `after-user` to place text after a real user message. Set the audience, then enable the module and rule. DSH Plugin Manager now controls the entire plugin. To keep it paused after upgrading, disable it there.
- Check both save and publication status. Send a matching message and run diagnostics to locate the rule on the canvas. If publication failed after saving, retry publication only.
- Edit installed rules under `$DSH_HOME/.prompt-tool/modules/<id>/rules/`. Write back the current definition to keep `module.yml` up to date. If the entire `rules/` directory is missing, recovery uses a single valid swap backup first. Multiple or invalid backups stop recovery. Only when no backup exists does recovery use `module.yml`.
- Back up the entire module before overwriting or downgrading. Exports omit `memory.md` and `data/`. Review rules, variables and attachments before sharing.
- Add **Module data** under **Configure capabilities**, then save and enable the module. Use `read_data` and `write_data` for records (the default), variables (`resource: variable`) and files (`resource: file`). The separate file and variable capabilities remain available and are optional. See the [examples](skills/dsh-module/reference.md#读写模块数据).
- Each module shares its memory across projects and sessions without per-session or per-source grants. Pause or resume recording under **Configure capabilities → Module data**, even without an open session. Queries remain available while paused. Re-enabling the module preserves the pause. Resuming skips messages sent during the pause.
- [Back up before upgrading](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/dev/docs/asset-transfer.md#模块记忆升级). Update older modules manually. Previous ledgers, pauses, withdrawals, summaries and learning items do not carry over.
- Add **Dispatch auxiliary model** to a rule, enter the prompt and choose a task type. Each action uses its own prompt. The model and reasoning effort default to **Settings → Models**. Reapply any overrides under **Module auxiliary model**.
- For [custom tasks](skills/dsh-module/reference.md#辅助模型派遣), enable rules and variables. The model receives the prompt and one input module variable. Its reply goes to the output module variable. Tasks run after a normal main user turn by default. For scheduled runs, choose **Periodic check** and enable **Memory maintenance**. Empty inputs are skipped.
- For **Consolidate memory**, enable **Module data**. By default, the bundled Soul rule runs at the end of a main user turn with at least three pending records. You can also use `write_data` with `assist` below this threshold for one pending batch. Set `full: true` to review all active records in batches. When you switch to **Manual only**, requests must meet the rule conditions. Remove the record count condition to allow any count. The model receives no linked conversation text. New input interrupts consolidation and preserves published batches. The bundled Soul prompt asks the model to merge duplicates and remove redundant, obsolete or unneeded records from recall. Ledger history remains available.
- Automatic tasks can incur charges for repeated calls. Check the provider, triggers and input before enabling a task. Review output variables before sharing exports.
- Updates preserve existing modules. Editing user instructions requires permission. See the [module guide](skills/dsh-module/SKILL.md) and [data transfer guide](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/dev/docs/asset-transfer.md) in Chinese.

## 开发与来源

在仓库根目录使用 `pnpm install --frozen-lockfile` 和 `pnpm run verify:ci` 验证本地构建。可用插件管理器的 `link:` 指向本地仓库绝对路径。

[MIT](LICENSE) · [第三方许可](engine/THIRD_PARTY_LICENSES)

部分能力参考 [anchored-standard](https://github.com/xiaobright/dsh-anchored-standard)、[router-standard](https://github.com/yjh051108/dsh-router-standard) 与 [super-injector](https://github.com/yjh051108/dsh-super-injector)。相关模块改编自 [Ponytail](https://github.com/DietrichGebert/ponytail)、[Caveman](https://github.com/JuliusBrussee/caveman) 和 [Soul](https://github.com/cyanwell/dsh-agent-soul)。
