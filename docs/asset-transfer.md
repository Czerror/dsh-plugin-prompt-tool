# 模块交换与记忆迁移

## 导入与覆盖

在工作台「模块」中选「导入」，打开 YAML、JSON、目录或 ZIP。原生包以完整的 `module.yml` 为准，忽略包内 `rules/`。模板和相对路径引用的组合须另存为附件。目录过大可先压缩，来源和解压总量各限 64 MiB，最多 2048 项。

未指定目标 ID 时，遇到相同 ID 默认另存。覆盖前备份整个目标目录，核对预览中的目标 ID、文件、规则和诊断。更改选择或版本冲突后重新预览并确认。安装成功后若列表刷新失败，只需刷新列表。

| 覆盖入口 | 目标目录保留的内容 |
| --- | --- |
| 工作台普通包 | 只保留 `data/`，同名数据以原文件为准。旧 `memory.md` 和包外附件会丢失 |
| 角色来源或 `module_import` 工具 | 另保留原 `memory.md`、未替换的头像和其他未替换的用户附件 |

普通覆盖会保留目标模块的账本和记忆状态，包括暂停和撤回选择。请先核对[现有模块的记忆](#模块记忆升级)。仍在使用旧版项目知识库时，按[离线切换](#共享记忆离线切换)操作。

交换含 `capabilities` 的模块前，确认接收端插件提供 `CAPABILITY_CATALOG`。6.5.0 无法装配仅使用新目录的模块，模板里的 `engineCompat` 无法判断此项兼容性。

模块中的注入动作只接受内置内容策略。旧模块若通过 `strategyDir` 加载外部脚本，须先把相关动作改为内置策略或声明式规则。独立引擎的受信调用方仍可指定策略目录。

### SillyTavern 转换

保留原始 JSON 预设、PNG 或 JSON 角色卡、世界书。转换生成普通模块，导出无法还原原格式。按提示选择来源类型和顺序组，启用前检查转换报告与规则。

- **角色和标签过滤失效**，世界书条目可能对所有角色生效。先停用受限条目，再调整触发条件。
- 新导入的 ST 局部变量按会话和模块隔离。缺值时不回退到同名模块或全局变量。全局变量仍由同一安装共享。**已安装模块沿用原作用域，不自动迁移历史值。**
- 要让配套模块共享同一会话的变量，在各自「模块变量 → ST 会话变量共享组」填写相同的模块 ID 名单（模块根字段 `variableGroup`），如 `card,lore`。名单须含自身，顺序不限，留空退出共享。复制或另存为新 ID 时，副本不加入原组。`soul.mark` 始终归本模块。
- 开启 `recursive_scanning` 后，世界书用展开后的正文继续匹配。合并导入时，仅开启递归的世界书共享扫描内容。扫描只预览，最终获准投递的条目才提交一次变量变更。
- 声明 `token_budget` 时，DSH 按单条消息估算用量，可能与 ST 分词结果不同。缺少估算服务时跳过受预算限制的条目。
- `pre-step` 消息统一使用 `user`。开场白、示例对话及世界书条目的原角色保留在来源信息中。历史深度与特殊位置改用当前消息批的插入点。角色深度提示词默认停用，启用后插入消息批开头。
- 依赖生成类型、向量或 outlet 的规则会禁用。脚本不执行，采样参数需另设。检查空变量和触发词。

## 导出、复制与分享

模块「更多」中的「回写 module.yml」只更新根定义。「回写并导出」还下载当前定义。YAML 只含定义，ZIP 另含已有的可分享附件。导出不验证附件是否齐全或规则能否运行。内置模块同 ID 的 ZIP 只带定义和用户覆盖文件，其余资产依赖接收端插件。

分享前检查规则正文、模块变量、根 `agents.md`、角色原图和其他附件。导出排除 `memory.md`、`data/`、运行状态、全局变量及工作区指令和策略。

**本地复制会带上私有文件和账本。** 副本使用独立的条目 ID，可读取新格式记录和手动记录。旧版依赖来源登记的记录只在保有相应状态的原模块中可用。复制不会恢复已撤回的内容。

## 模块记忆升级

**已有 Soul 共享账本可原地升级。** 先备份模块目录和宿主存储。保留 `data/soul-ledger.jsonl`、`data/.soul-ledger.json` 和 `data/.soul/memory/` 原路径。新建账本使用 `data/ledger.jsonl` 和 `data/.ledger.json`，新建摘要目录使用 `data/.memory/`。同一模块同时存在两份账本时会停止读写，须先核对，切勿直接拼接。

- 原模块保留暂停状态、摘要和学习项。旧账中没有来源登记的手动记录也可查询。旧版已撤回的来源继续停用，依赖失效记录的摘要和学习项不再生效。
- [模块数据](../README.md#模块数据)默认开启记录，无需重新启用模块或授权会话、来源。旧版 `soul-permissions` 动作不再生效。升级前核对「配置能力」中的工具和受众，按需限定主会话或子代理。
- 旧能力 `plugin.soul-ledger` 和 `plugin.soul-maintenance` 分别兼容 `plugin.module-data` 和 `plugin.memory-maintenance`。新旧声明择一保留。
- 模块包和 `data-import` 不能导入账本、账本元数据或 `data/.memory/`、`data/.soul/` 下的私有资料。

### 旧工具和规则

**自定义正文和直接调用须手动更新。** `soul_ledger` 和 `manage_soul` 都按动作拆分。查询记录、查看状态和待整理项改用 `read_data`，追加、收口、学习和整理改用 `write_data`。见[读写示例](../skills/dsh-module/reference.md#读写模块数据)。

- 工具可见名单中，`allow` 同时列出两个旧名时映射为两个新名。只列一个旧名会报错，请按实际需求改用新名。`deny` 列任一旧名都会屏蔽两个新工具。旧 `tool.name` 条件检查两个新工具。
- 自定义工具的静态委托按 `execute.args.action` 选择读写工具，限定为 `record`。动作须属于原工具。动作缺失、动态传入或已停用时，请显式指定新工具和有效动作。
- 运行变量 `memory.open`、`memory.total`、`memory.pendingReview` 和 `memory.learning` 兼容同名的 `soul.` 前缀。旧运行变量 `soul.mark`、`soul.markAt`、`soul.lead` 和 `soul.leadSessionId` 已停用。会话变量 `soul.mark` 仍可按键读取。

## 共享记忆离线切换

**仅从更早的项目知识库切换时，模块记忆从空白开始。** 新版不迁移该知识库的账本、绑定、授权、摘要和学习记录。停用的路径包括 `data/02-soul.jsonl`、`data/02-墨.jsonl`、`data/.soul-ledger-v2.json`、`data/.soul/SELF.md`、`data/general/` 和 `data/projects/`。

1. 切换前停止旧部署的写入，等辅助整理结束。离线备份整个旧部署、模块私有目录、宿主存储和外部项目知识库。核对备份可恢复后再切换。模块导出包不含私有数据，不能代替备份。
2. 用独立的 `DSH_HOME` 和新版模块启动。不要复用旧存储或整体复制 `data/`。升级后、启用前，核对自有规则、检索路径、清单、覆盖模板和已生成的 `data/AGENTS.md`。不要将检索指向旧库或备份。
3. 按需[启用模块数据](../README.md#模块数据)。核对原文和现状后，将仍需保留的事实写成新记录。不要把旧项目账本改名、拼接或导入新账本。回退时先停写，再在独立环境中恢复旧部署备份。

## 私有数据迁移

以下命令只用于普通私有文件和清单初始化，不用于迁移旧记忆。在 Web 或 TUI 中将 `demo` 换成已安装的用户模块 ID，按实际路径逐个列出 UTF-8 文件。

```text
/prompt-tool data-import {"moduleId":"demo","sourceDirectory":"D:/my-data","paths":["notes.jsonl"]}
```

核对预览后，在原请求中加 `expectedRevision`，值取返回的 `revision`。只补齐 `data/` 缺失项，保留来源和冲突目标。按模块清单初始化时，用 `"initialize":true` 替换来源目录和文件列表。

Soul 在 SELF 规则中提供默认人设。初始化只补齐 `data/AGENTS.md`，首次正式记账时创建账本。

在工作台打开 Soul 模块的「SELF（按变化投递）」规则，选择「注入文本」，在「注入内容」中填写固定人设。离开规则编辑区时自动保存。下次模型请求前，SELF 按变化投递。**规则正文随模块导出**，单独使用规则正文即可。

旧填充器 `soul-self`、`soul-self-changes` 会在规则正文前拼入可选的 `data/SELF.src.md`。改用「模块记忆上下文」或「模块记忆变更」后，只读取规则中的模板。切换前先备份本地骨架，将允许分享的内容和占位符移入「注入内容」，核对实际投递结果。**骨架文件不随模块导出，移入规则的内容会随模块导出。**

## 查询、暂停与恢复

用 `read_data` 指定实际 `moduleId`。按主题查询用 `recall` 和 `query`，续做用 `resume` 查交接和未结事项，两者最多返回三条摘要。用 `detail` 和命中条目的 `targetId` 查详情。账本翻页用 `list`，未结事项选 `view: pending`。查看待整理记录用 `action: pending`。

会话原文仅用于追溯。需要核对出处时，将详情返回的 `reference` 交给「模块检索」的 `open_reference`。删除原会话后，账本、学习项和已发布摘要仍保留，对应原文无法回取。辅助整理只发送所选记录，旧提示词中要求读取关联原文 `material` 的指令应改为依据 `record` 整理。

在[模块设置](../README.md#模块数据)中暂停或恢复记录，也可使用命令。将 `demo` 换成实际模块 ID。

```text
/prompt-tool knowledge {"moduleId":"demo","action":"status"}
/prompt-tool knowledge {"moduleId":"demo","action":"disable","expectedRevision":"status 返回的 revision"}
```

`continuity.enabled` 为 `true` 表示正在记录。用 `disable` 暂停，用 `enable` 恢复，每次都传入最新 `status` 的顶层 `revision` 作为 `expectedRevision`。暂停期间仍可查询，不能追加记录、收口、整理、新增或确认学习。旧版来源预览、授权和撤权命令已停用。

用 `learning-list` 查看学习项。确认候选用 `learning-confirm`，撤回条目及其后续替代项用 `learning-withdraw`。两者都要将学习项 ID 填入 `sourceId`，将最新版本填入 `expectedRevision`。

## 升级与降级

日常编辑只更新 [具名规则](adr/architecture.md#具名规则文件与恢复)。升级插件不会覆盖已有用户副本。旧格式被拒时，重新导入原始来源或按报错转换旧字段，手工重建人设规则。遇到旧记忆或角色来源标记，先备份并将私有记忆拆入 `memory.md`，不要只删标记就分享。

**四种运行事件已改名，不再接受 `action` 字段。** 原来明确执行注入或替换的动作，升级前按下表修改 `kind` 并删除 `action`。

| 旧 `kind` | 新 `kind` |
|---|---|
| `request-finish` | `request-finish-inject` |
| `tool-settled` | `tool-settled-inject` |
| `ptc-state-lost` | `ptc-state-lost-inject` |
| `ptc-dispatch-log` | `ptc-dispatch-log-replace` |

旧版 `action: observe` 或省略 `action` 表示仅观察，请移除这些动作，不要改成会执行的新动作。停用规则仍会校验。若顶层 `then` 变空，请删除无用规则或改写仍需保留的分支。

**旧版 Soul 升级前先检查模板。** 如果以下规则仍依赖插件包内的模板，更新后会因文件缺失而加载失败。先备份模块，再对照[新版定义](../modules/soul/module.yml)，把 `soul-core`、`soul-core-sub`、`soul-layers`、`soul-echo`、`soul-vital` 和 `soul-ledger` 各自的 `config.templateFile` 换成对应的 `config.text`。合并自定义正文，保留触发条件，核对后同步更新恢复用的 `module.yml`。

`/prompt-tool upgrade` 适用于含 `soul-ledger-open` 和 `soul-check` 两条规则的 Soul 副本。它只升级模块定义和配套资产，不补回已移除的模板，也不迁移项目知识库。将 `demo` 换成实际模块 ID，执行 `/prompt-tool upgrade {"moduleId":"demo","action":"preview"}`。仅在返回 `ready` 且核对规则、能力和正文后，改用 `confirm`，原样带回 `expectedRevision`、`expectedSourceDigest`、`expectedPreviewRevision`。冲突时重新核对。

**手动和自动辅助整理共用提示词规则。** 为「辅助整理记忆」任务 `memory-organize` 添加一个 `auxiliary-prompt` 动作。旧任务名 `soul-continuity-organize` 仍可识别。两种名称合计须恰好命中一个提示词动作，否则不会调用辅助模型。宿主仍用 `soul-continuity-organize` 保存提供方、模型和推理等级偏好，无需改键。

升级预览仅在缺少 `soul-organize-prompt` 规则（ID 不区分大小写）且没有同任务提示词动作时建议补入。停用的规则和条件分支中的动作也计入检查。

降级时请按[共享记忆离线切换](#共享记忆离线切换)中的回退步骤操作。不要让两个版本共用存储。
