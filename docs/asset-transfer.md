# 模块交换与知识库授权

## 导入与覆盖

在工作台「模块」中选「导入」，打开 YAML、JSON、目录或 ZIP。原生包以完整的 `module.yml` 为准，忽略包内 `rules/`。模板和相对路径引用的组合须另存为附件。目录过大可先压缩，来源和解压总量各限 64 MiB，最多 2048 项。

未指定目标 ID 时，遇到相同 ID 默认另存。覆盖前备份整个目标目录，核对预览中的目标 ID、文件、规则和诊断。更改选择或版本冲突后重新预览并确认。安装成功后若列表刷新失败，只需刷新列表。

| 覆盖入口 | 目标目录保留的内容 |
| --- | --- |
| 工作台普通包 | 只保留 `data/`，同名数据以原文件为准。旧 `memory.md` 和包外附件会丢失 |
| 角色来源或 `module_import` 工具 | 另保留原 `memory.md`、未替换的头像和其他未替换的用户附件 |

普通覆盖可能改变目录身份，使知识库绑定失效。需保留绑定时先检查是否支持[受控升级](#升级与降级)。

交换含 `capabilities` 的模块前，确认接收端插件提供 `CAPABILITY_CATALOG`。6.5.0 无法装配仅使用新目录的模块，模板里的 `engineCompat` 无法判断此项兼容性。

模块中的注入动作只接受内置内容策略。旧模块若通过 `strategyDir` 加载外部脚本，须先把相关动作改为内置策略或声明式规则。独立引擎的受信调用方仍可指定策略目录。

### SillyTavern 转换

保留原始 JSON 预设、PNG 或 JSON 角色卡、世界书。转换生成普通模块，导出无法还原原格式。按提示选择来源类型和顺序组，启用前检查转换报告与规则。

- **角色和标签过滤失效**，世界书条目可能对所有角色生效。先停用受限条目，再调整触发条件。
- 世界书的 `recursive_scanning` 控制递归扫描。合并导入时，开启递归的世界书共享扫描内容，关闭或未设置的世界书不参与递归。
- `pre-step` 消息统一使用 `user`。开场白、示例对话及世界书条目的原角色保留在来源信息中。历史深度与特殊位置改用当前消息批的插入点。角色深度提示词默认停用，启用后插入消息批开头。
- 依赖生成类型、向量或 outlet 的规则会禁用。脚本不执行，采样参数需另设。检查空变量和触发词，导入的模块变量跨会话共享。

## 导出、复制与分享

模块「更多」中的「回写 module.yml」只更新根定义。「回写并导出」还下载当前定义。YAML 只含定义，ZIP 另含已有的可分享附件。导出不验证附件是否齐全或规则能否运行。内置模块同 ID 的 ZIP 只带定义和用户覆盖文件，其余资产依赖接收端插件。

分享前检查规则正文、模块变量、根 `agents.md`、角色原图和其他附件。导出排除 `memory.md`、`data/`、运行状态、全局变量及工作区指令和策略。**本地复制会带上私有文件**。知识库授权不随复制或交换转移。

## 私有数据迁移

在 Web 或 TUI 中由用户执行以下命令。将 `demo` 换成已安装的用户模块 ID，按实际路径逐个列出 UTF-8 文件。

```text
/prompt-tool data-import {"moduleId":"demo","sourceDirectory":"D:/my-data","paths":["notes.jsonl"]}
```

核对预览后，在原请求中加 `expectedRevision`，值取返回的 `revision`。只补齐 `data/` 缺失项，保留来源和冲突目标。旧名 `02-墨.jsonl` 导入为 `02-soul.jsonl`，目标已有旧账本时先核对迁移。按模块清单初始化时，用 `"initialize":true` 替换来源目录和文件列表。

新版 Soul 在 SELF 规则中提供默认人设。初始化只补齐 `AGENTS.md`，首次正式记账时创建账本。新模板不再预建或默认扫描旧版编号目录。已有文件和显式检索路径保留。复制旧资料到新模块后，按需指定要检索的文本路径。

在工作台打开 Soul 模块的「SELF（按变化投递）」规则，选择「注入文本」，在「注入内容」中填写固定人设。离开规则编辑区时自动保存。下次模型请求前，SELF 按变化投递。**规则正文随模块导出**，单独使用规则正文即可。

旧版 `data/SELF.src.md` 仍可用，内容会拼在规则正文之前，文件本身不随模块导出。迁移时，先备份，再把允许分享的内容移到「注入内容」，核对保存结果后从旧文件移走相同内容。只在本地使用的内容和需要解析的模板占位符留在旧文件中。规则正文按原文投递。两处至少保留一处有效正文。旧包缺少私有文件且仍使用旧版默认空规则时，受控升级会在预览中补入默认人设。

## 知识库授权与撤权

默认未接入。在主会话中打开模块的 **配置能力 → 记忆账本 → 绑定外部知识库**。点「选择目录并绑定」选定目录，或输入绝对路径后点「绑定」。这一步立即授权写入 `general/` 和 `projects/`，将当前工作目录设为项目，并为该模块开启持续记忆。辅助整理可能消耗模型额度。已有资料不会自动获得读取授权。

同一会话可以添加多个项目，每次只选一个。切换后，新记录归入所选项目，原记录保留原归属。检索只使用当前项目和通用范围内已授权的资料。原始账本和可选的 SELF 私有文件仍保存在模块的 `data/` 目录，外部知识库存放整理后发布的内容。

已绑定但未参与时，在目标主会话核对工作目录，点「按工作目录启用」或「按工作目录补全配置」。也可执行 `/prompt-tool knowledge {"moduleId":"soul","action":"status"}`，按 `continuity.nextAction` 选择项目或启用，核对 `enabled`、`hasProject` 和 `participating`。生效界线之后的新消息才能作为新记录的自动来源。

单独选择授权范围、登记旧资料或管理学习时，使用 `/prompt-tool knowledge`，每次指定 `moduleId` 和 `action`。

```text
/prompt-tool knowledge {"moduleId":"demo","action":"preview","read":[],"write":["general","projects"]}
```

1. 默认根为模块的 `data/`，也可用绝对路径 `root`。在 `read` 逐个列出旧文件，按需选择通用和项目写入范围。核对后保持选择，改用 `confirm`，将预览的 `revision` 填入 `expectedRevision`。重新绑定需重选来源。
2. 用 `sources` 查来源、当前项目、已绑定项目和版本。选项目、启停、撤权和管理学习时，将最新的 `revision` 填入 `expectedRevision`。用 `project` 加绝对路径 `projectDirectory` 添加或切换当前项目。同仓 worktree 共享项目，独立克隆分开。
3. 登记旧资料用 `source-preview`，指定 `scope` 为 `general` 或 `project`，提供已选文件的 `path` 或历史会话的 `sessionId` 和事件序号 `seqs`。改用 `source-confirm` 并保留选择，带回预览的 `expectedRevision`。
4. 在已绑定项目的会话中用 `enable` 开始持续记忆。无法读取当前会话时会拒绝启用。开关作用于来源模块，同项目的后续会话可自动参与，子任务继承派发范围。每个会话只自动处理参与后的新材料，旧资料需另行登记。辅助整理可能调用会话模型并消耗额度。`disable` 停止新处理，保留原文和已授权查询。
5. 用 `revoke` 加 `sourceId` 撤权。相关摘要与学习停止注入，原文保留，已投递内容无法收回。
6. 符合条件的明确长期反馈或证据充分且评估通过的推断可自动采纳。核心与锁定项须用户确认。用 `learning-list` 查看学习记录，以条目 ID 作 `sourceId`，用 `learning-confirm` 确认、`learning-withdraw` 撤回或 `learning-forget` 停用条目及其后续依赖。

### 项目记忆与会话原文

**删除会话后，已登记的正式记忆、已采纳学习和已发布资料仍按原授权保留。** 原会话缺失时无法回取对应原文。停止使用某个来源请执行 `revoke`，需要停用学习时按上面的学习操作处理。自动登记的聊天材料不会因此变成正式记忆。

新会话的 SELF 只常驻身份、已确认的核心与锁定原则、必要状态和查询指引。普通学习、交接和未结事项按需查询。内置模块的 SELF 默认预算为 4 KiB，已有副本沿用各自的配置。该预算仅限制单次 SELF 正文。

调用 `soul_ledger` 时指定实际 `moduleId`。按主题查决定、经验、成果或学习时用 `action: recall` 和 `query`。明确续做时用 `action: resume` 查交接和未结事项。两者最多返回三条摘要。用 `action: detail` 和命中条目的 `targetId` 查详情。需要核对出处时，把返回的 `reference` 交给 `open_reference`。原始资料搜索仍用 `search_sources`，账本翻页仍用 `list`。

### 逐条授权旧账

绑定知识库后，缺少受控来源的旧账默认待归类。用户在主会话查看原件后，选择只让当前项目查阅（`project`）或允许跨项目查阅（`general`）。项目授权前先选定项目。将以下命令中的模块 ID、条目 ID 和版本换成实际值。

```text
/prompt-tool knowledge {"moduleId":"soul","action":"legacy-list","limit":10}
/prompt-tool knowledge {"moduleId":"soul","action":"legacy-preview","entryId":"条目ID","scope":"project"}
/prompt-tool knowledge {"moduleId":"soul","action":"legacy-confirm","entryId":"条目ID","scope":"project","expectedRevision":"预览返回的expectedRevision"}
```

列表中 `entries[].id` 为条目 ID，`scopes` 显示通用及当前项目的有效授权。有下一页时保持 `limit`，将 `nextCursor` 传给 `cursor`。确认时保持预览的条目、范围和会话不变。撤权用 `legacy-revoke`，指定同一 `entryId` 和 `scope`，将最新列表的 `revision` 作为 `expectedRevision`。

主会话通过 `soul_ledger` 的 `list` 查阅已授权历史。授权不重写原行，不补造会话来源，也不会把旧账自动加入待办、交接、学习或整理。已交付给会话的内容不会因撤权消失。

## 升级与降级

日常编辑只更新 [具名规则](adr/architecture.md#具名规则文件与恢复)。升级插件不会覆盖已有用户副本。旧格式被拒时，重新导入原始来源或按报错转换旧字段，手工重建人设规则。遇到旧记忆或角色来源标记，先备份并将私有记忆拆入 `memory.md`，不要只删标记就分享。

受控升级适用于含 `soul-ledger-open` 和 `soul-check` 两条规则的 Soul 旧副本，可保留私有数据和知识库绑定。将 `demo` 换成实际模块 ID，执行 `/prompt-tool upgrade {"moduleId":"demo","action":"preview"}`。仅在返回 `ready` 且核对规则、能力和正文后，改用 `confirm`，原样带回 `expectedRevision`、`expectedSourceDigest`、`expectedPreviewRevision`。冲突时重新核对。

降级前在已绑定项目中关闭持续记忆，停用账本写入、SELF 和提醒，等待辅助请求取消。旧版会忽略账本收口记录，保留所有 `close` 行。导出最新 ZIP，另存私有数据。在独立 `DSH_HOME` 的全新模块目录解包，只恢复兼容的数据和启用设置。返回新版时，显式导入旧版改过的完整定义和附件。
