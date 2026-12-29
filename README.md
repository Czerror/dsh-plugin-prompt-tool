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

在终端用 `/prompt-tool module <模块ID> status` 查看状态并将该模块设为当前 Agent 后续命令的默认目标。编辑前可用 `/prompt-tool module` 核对。自行编写模块时，从[模块技能](skills/dsh-module/SKILL.md)、[配置示例](templates/)和[引擎源码](src/engine/)核对当前支持的能力。

## 数据与权限

已安装模块位于 `$DSH_HOME/.prompt-tool/modules/<id>/`。日常编辑写入 `rules/`，外部手改后刷新工作台。要更新恢复用的 `module.yml`，请选择「回写 module.yml」或「回写并导出」。

仅整个 `rules/` 缺失时才自动恢复。优先恢复唯一且有效的交换备份，没有备份时才从 `module.yml` 重建。备份无效或有多份时保留现场。单个文件损坏时先备份，再就地修复。

升级保留已安装模块。新版本的内置配置需显式更新用户副本。覆盖导入或降级前备份整个模块目录。导出不含 `memory.md` 和 `data/`，分享前仍须核对规则、变量和附件。用户指令保存在原文件中，编辑需要授权。

**旧版项目知识库须[离线切换](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/dev/docs/asset-transfer.md#共享记忆离线切换)。** 先停写并自行备份旧部署和项目知识库。新记忆从空白开始，不继承旧授权。

**在主会话启用带「记忆账本」的 Soul 模块，即授权记录并跨项目、跨会话共享记忆。** 访问原文仍需单独授权。启用前请先[处理本地未结事项](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/dev/docs/asset-transfer.md#共享记忆授权与撤权)。升级后模块已启用但尚未授权时，先停用再启用。

在「配置能力 → 记忆账本」可暂停或恢复记录。暂停期间仍可查询已授权记忆。重新启用模块会保留暂停状态，恢复记录后不补采暂停期间的消息。

「Soul 辅助整理」默认使用「设置 → 模型」中的辅助模型和推理等级。可在插件设置中单独指定。手动和自动整理都会将获授权的账本条目及关联原文发送给所选模型的提供方，可能与主会话不同。

内置 Soul 的「自动整理积压材料」规则在主会话的用户回合正常结束时检查待整理数。默认满 3 条启动，按登记顺序分批处理可用记录，最后只剩 1、2 条也会继续到清零。新输入会打断整理，已发布的结果保留。下一轮重新判断启动条件。

手动整理只请求一批。自动启动后可能调用多次辅助模型，增加模型费用。每批都要成功发布并减少待整理数才会继续。缺少可用原文、模型失败或无法发布时会停止并提示原因；正常积压和用户打断不显示黄色告警。

在规则面板调整「读取会话面板」条件，或停用该规则以仅保留手动整理。已有模块不会被覆盖，可添加「辅助模型派遣」动作并选择「Soul 辅助整理」。手动与自动整理都遵守「辅助整理」权限和记录暂停状态。

「辅助模型派遣」动作中的「单批输入目标」可填 1–32768 的整数（tokens）。填写后仅覆盖这条规则启动的各批次；清空则继承「记忆维护」中的设置，默认 4096。手动整理始终用模块设置。该值用于估算每批可放入的材料，不会拆开首条过长记录。

[数据交换、转换损失与撤权](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/dev/docs/asset-transfer.md) · [长期架构决策](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/dev/docs/adr/architecture.md)

## English

Use rules to change prompts, tools and session behavior while keeping the official DSH preset. Modules group rules and independent capabilities.

- Expand a module and choose **Configure capabilities** to select tools, audience and settings. Save and check each Agent’s status. The default policy reuses existing tools and supplies missing ones when their dependencies are ready. Changes apply to newly captured steps.
- Check `engines` in [package.json](package.json). [Upgrade notes](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/dev/CHANGELOG.md) cover older hosts. Add `dsh-plugin-prompt-tool` in the plugin manager, enable it, and restart the profile if prompted. For the CLI, use the [installation commands](#安装) with your profile name.
- Open **Prompt Tool**. Create or import a module, review the preview, and add a built-in rule. Choose `pre-step` and `after-user` to place text after a real user message. Set the audience, then enable the module and rule. DSH Plugin Manager now controls the entire plugin. To keep it paused after upgrading, disable it there.
- Check both save and publication status. Send a matching message and run diagnostics to locate the rule on the canvas. If publication failed after saving, retry publication only.
- Edit installed rules under `$DSH_HOME/.prompt-tool/modules/<id>/rules/`. Write back the current definition to keep `module.yml` up to date. If the entire `rules/` directory is missing, recovery uses a single valid swap backup first. Multiple or invalid backups stop recovery. Only when no backup exists does recovery use `module.yml`.
- Back up the entire module before overwriting or downgrading. Exports omit `memory.md` and `data/`. Review rules, variables and attachments before sharing.
- **Migrating from the old project knowledge base requires an [offline switch](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/dev/docs/asset-transfer.md#共享记忆离线切换).** Stop writes and back up the old deployment and project knowledge base first. Shared memory starts empty. Previous grants do not carry over.
- Resolve local open items first. Enabling a Soul module with **Memory ledger** in a main session authorizes recording and sharing memory across projects and sessions. Original sources require separate permission. If an upgrade left the module enabled without recording permission, turn it off and back on.
- Pause or resume recording under **Configure capabilities → Memory ledger**. Authorized memory stays available while paused. Re-enabling the module keeps recording paused. Resuming skips messages sent during the pause.
- **Soul assisted consolidation** uses the auxiliary model and reasoning effort in **Settings → Models** by default. You can override them in the plugin settings. Manual and automatic consolidation send authorized ledger entries and related source material to the selected provider, which may differ from the main conversation’s provider.
- The built-in **Soul** rule starts at three pending records by default, after a main user turn. It processes batches in order until none remain, including a final batch below the threshold. New input interrupts the run without undoing published batches. The next turn checks the rule again. Manual requests process one batch. An automatic run may incur charges for multiple model calls. Yellow alerts indicate a blocker, not a nonempty queue.
- **Dispatch auxiliary model** accepts an optional batch input target of 1–32768 tokens. It applies only to batches started by that action. Clear it to use the module setting (default 4096), which manual requests always use. The target is an estimate; the first record stays intact even if it exceeds that target.
- Updates preserve existing modules. Editing user instructions requires permission. See the [module guide](skills/dsh-module/SKILL.md) and [data transfer guide](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/dev/docs/asset-transfer.md) in Chinese.

## 开发与来源

在仓库根目录使用 `pnpm install --frozen-lockfile` 和 `pnpm run verify:ci` 验证本地构建。可用插件管理器的 `link:` 指向本地仓库绝对路径。

[MIT](LICENSE) · [第三方许可](engine/THIRD_PARTY_LICENSES)

部分能力参考 [anchored-standard](https://github.com/xiaobright/dsh-anchored-standard)、[router-standard](https://github.com/yjh051108/dsh-router-standard) 与 [super-injector](https://github.com/yjh051108/dsh-super-injector)。相关模块改编自 [Ponytail](https://github.com/DietrichGebert/ponytail)、[Caveman](https://github.com/JuliusBrussee/caveman) 和 [Soul](https://github.com/cyanwell/dsh-agent-soul)。
