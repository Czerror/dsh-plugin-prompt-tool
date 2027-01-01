# 模块交换与记忆迁移

## 导入与覆盖

在工作台「模块」中选「导入」，打开 YAML、JSON、目录或 ZIP。原生包以完整的 `module.yml` 为准，忽略包内 `rules/`。模板和相对路径引用的组合须另存为附件。目录过大可先压缩，来源和解压总量各限 64 MiB，最多 2048 项。

未指定目标 ID 时，遇到相同 ID 默认另存。覆盖前备份整个目标目录，核对预览中的目标 ID、文件、规则和诊断。更改选择或版本冲突后重新预览并确认。安装成功后若列表刷新失败，只需刷新列表。

| 覆盖入口 | 目标目录保留的内容 |
| --- | --- |
| 工作台普通包 | 只保留 `data/`，同名数据以原文件为准。旧 `memory.md` 和包外附件会丢失 |
| 角色来源或 `module_import` 工具 | 另保留原 `memory.md`、未替换的头像和其他未替换的用户附件 |

覆盖当前格式的模块时，保留目标账本和记忆状态。使用旧格式时，先按[模块记忆升级](#模块记忆升级)备份和核对数据。

交换含 `capabilities` 的模块前，确认接收端插件提供 `CAPABILITY_CATALOG`。6.5.0 无法装配仅使用新目录的模块，模板里的 `engineCompat` 无法判断此项兼容性。

模块中的注入动作只接受内置内容策略。旧模块若通过 `strategyDir` 加载外部脚本，须先把相关动作改为内置策略或声明式规则。独立引擎的受信调用方仍可指定策略目录。

### SillyTavern 转换

保留原始 JSON 预设、PNG 或 JSON 角色卡、世界书。转换生成普通模块，导出无法还原原格式。按提示选择来源类型和顺序组，启用前检查转换报告与规则。

- **角色和标签过滤失效**，世界书条目可能对所有角色生效。先停用受限条目，再调整触发条件。
- 新导入的 ST 局部变量按会话和模块隔离。缺值时不回退到同名模块或全局变量。全局变量仍由同一安装共享。**已安装模块沿用原作用域，不自动迁移历史值。**
- 要让配套模块共享同一会话的变量，在各自「模块变量 → ST 会话变量共享组」填写相同的模块 ID 名单（模块根字段 `variableGroup`），如 `card,lore`。名单须含自身，顺序不限。组内所有键按同一规则共享。加入时不迁移原有私有值，留空退出后恢复本模块的值。复制或另存为新 ID 时，副本不加入原组。
- 开启 `recursive_scanning` 后，世界书用展开后的正文继续匹配。合并导入时，仅开启递归的世界书共享扫描内容。扫描只预览，最终获准投递的条目才提交一次变量变更。
- 声明 `token_budget` 时，DSH 按单条消息估算用量，可能与 ST 分词结果不同。缺少估算服务时跳过受预算限制的条目。
- `pre-step` 消息统一使用 `user`。开场白、示例对话及世界书条目的原角色保留在来源信息中。历史深度与特殊位置改用当前消息批的插入点。角色深度提示词默认停用，启用后插入消息批开头。
- 依赖生成类型、向量或 outlet 的规则会禁用。脚本不执行，采样参数需另设。检查空变量和触发词。

## 导出、复制与分享

模块「更多」中的「回写 module.yml」只更新根定义。「回写并导出」还下载当前定义。YAML 只含定义，ZIP 另含已有的可分享附件。导出不验证附件是否齐全或规则能否运行。内置模块同 ID 的 ZIP 只带定义和用户覆盖文件，其余资产依赖接收端插件。

分享前检查规则正文、模块变量、根 `agents.md`、角色原图和其他附件。导出排除 `memory.md`、`data/`、运行状态、全局变量及工作区指令和策略。

**本地复制会带上私有文件和账本。** 条目 ID 保持不变，引用时须同时核对模块 ID。副本不继承原模块的暂停状态和学习项。启用前核对记录、辅助任务和输出变量。

## 模块记忆升级

**旧账本和宿主状态不会自动迁移。** 新版在 `data/.memory/ledger.jsonl` 记录数据，使用独立的宿主存储。旧版的暂停、撤回、学习和摘要状态不会带入。新模块默认开启记录。

1. 先停写，等辅助任务结束。离线备份模块目录、宿主存储和外部知识库，核对备份可恢复。模块导出包不含私有数据。
2. 将旧账本、旧摘要和知识库备份置于模块目录及检索范围之外。旧路径可能被当作普通文件读取。请勿将旧账本改名、拼接或复制到 `data/.memory/`。普通文件工具、模块导入和 `data-import` 均不能写入该目录。
3. 对照[当前模块契约](../skills/dsh-module/reference.md#读写模块数据)手动更新旧模块的能力、工具名单、委托、规则正文和模板。记录读写选 `plugin.module-data` 的 `read_data` 和 `write_data`。旧版专用名称、权限动作和模板骨架不再生效。把允许分享的模板内容移入规则，注意规则正文会随模块导出。
4. 检查会话变量共享组、模型设置和自动派遣规则。原先单独指定的辅助模型和推理等级须在 `module-auxiliary` 重新设置。若需暂停，在[模块数据](../README.md#模块数据)中重新选择后再启用模块。
5. 核对旧记录的原文、撤回状态和现状，只把仍需保留的内容写成新记录。用 `text` 提交正文，引用新写入的记录 ID 重建关联。回退前先停写，在独立环境中恢复配套版本和备份。

## 私有数据迁移

以下命令只用于普通私有文件和清单初始化，不用于迁移旧记忆。在 Web 或 TUI 中将 `demo` 换成已安装的用户模块 ID，按实际路径逐个列出 UTF-8 文件。

```text
/prompt-tool data-import {"moduleId":"demo","sourceDirectory":"D:/my-data","paths":["notes.jsonl"]}
```

核对预览后，在原请求中加 `expectedRevision`，值取返回的 `revision`。只补齐 `data/` 缺失项，保留来源和冲突目标。按模块清单初始化时，用 `"initialize":true` 替换来源目录和文件列表。

## 查询、暂停与恢复

用 `read_data` 指定实际 `moduleId`。按主题查询用 `recall` 和 `query`，续做用 `resume` 查交接和未结事项，两者最多返回三条摘要。用 `detail` 和命中条目的 `targetId` 查详情。账本翻页用 `list`，未结事项选 `view: pending`。查看待整理记录用 `action: pending`。

「模块检索」的 `search_sources` 可查询已声明的文件、已发布摘要和当前会话。要跨会话核对原文，将 `read_data` 的 `detail` 返回的 `reference` 交给同一模块的 `open_reference`。删除原会话后，账本、学习项和已发布摘要仍保留，对应原文无法回取。

在[模块设置](../README.md#模块数据)中暂停或恢复记录，也可使用命令。将 `demo` 换成实际模块 ID。

```text
/prompt-tool knowledge {"moduleId":"demo","action":"status"}
/prompt-tool knowledge {"moduleId":"demo","action":"disable","expectedRevision":"status 返回的 revision"}
```

`continuity.enabled` 为 `true` 表示正在记录。用 `disable` 暂停，用 `enable` 恢复，每次都传入最新 `status` 的顶层 `revision` 作为 `expectedRevision`。暂停期间仍可查询，不能追加记录、收口、整理、新增或确认学习。

用 `learning-list` 查看学习项。确认候选用 `learning-confirm`，撤回条目及其后续替代项用 `learning-withdraw`。两者都要将学习项 ID 填入 `learningId`，将最新版本填入 `expectedRevision`。

## 升级与降级

日常编辑只更新 [具名规则](adr/architecture.md#具名规则文件与恢复)。升级插件不会覆盖已有用户副本。旧格式被拒时，重新导入原始来源或按报错转换旧字段，手工重建人设规则。遇到旧记忆或角色来源标记，先备份并将私有记忆拆入 `memory.md`，不要只删标记就分享。

**合并辅助模型规则**　升级前备份 `rules/` 和 `module.yml`。把旧 `auxiliary-prompt` 的 `text` 移到同一模块对应的 `auxiliary-dispatch` 中，保留派遣条件。提示词原有独立条件时，按实际生效的条件组合拆成不同的派遣分支。见[派遣示例](../skills/dsh-module/reference.md#辅助模型派遣)。

原来只供手动整理的提示词改为 `auxiliary-dispatch` 并设置 `trigger: manual`，避免每回合自动运行。手动和自动整理原先共用一条无条件提示词时，保留一个自动整理动作即可。若要保留手动请求的独立条件，或存在多个自动整理动作，请按原提示词条件另设 `trigger: manual` 的整理分支，确保每次手动请求只命中一个动作。

移除旧提示词动作。若该规则已空，同时移除具名规则文件和 `rules/_settings.yml` 中的对应项。同步更新恢复用的 `module.yml`。旧版 Soul 保留 `soul-auto-organize`，合入 `soul-organize-prompt` 的正文。

升级或导入前，删除 `plugin.retrieval` 的 `with.sessions` 和旧配置中的 `moduleConfigs.retrieval.sessions`，空数组也要删除。若删除后只剩空的 `with:`，请一并删除该行或改为 `with: {}`。已安装模块修改 `rules/_settings.yml` 中的 `module`，导入或恢复使用的 `module.yml` 也要同步修改。账本记录和来源引用无需改动。

**四种运行事件已改名，不再接受 `action` 字段。** 原来明确执行注入或替换的动作，升级前按下表修改 `kind` 并删除 `action`。

| 旧 `kind` | 新 `kind` |
|---|---|
| `request-finish` | `request-finish-inject` |
| `tool-settled` | `tool-settled-inject` |
| `ptc-state-lost` | `ptc-state-lost-inject` |
| `ptc-dispatch-log` | `ptc-dispatch-log-replace` |

旧版 `action: observe` 或省略 `action` 表示仅观察，请移除这些动作，不要改成会执行的新动作。停用规则仍会校验。若顶层 `then` 变空，请删除无用规则或改写仍需保留的分支。

降级前按[模块记忆升级](#模块记忆升级)中的回退步骤恢复旧部署。不要让两个版本共用存储。
