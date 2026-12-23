# Changelog

[正式发布](https://github.com/Czerror/dsh-plugin-prompt-tool/releases) · [此前的完整记录](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/8bdba13c823aa57ec2b44dbf596c98d0c141a619/CHANGELOG.md)

## [Unreleased]

## [6.9.1] - 2026-12-23

### 规则与投递

- `assembly` 现在按 `maxPerTurn` 限制每轮执行次数。同一次装配中的工具描述和章节修改共用一次额度，下一轮重新计数。
- 工具可见性和指令策略仍在整轮内持续生效。旧配置中的 `maxPerTurn` 值会保留，编辑器显示说明并隐藏该输入框。
- 设为 `outermost` 的指令策略现在会生效。夹在两条合并注入之间的策略不再导致后一条正文丢失。自定义 ID 以 `agents-file-` 开头的合法注入也能正常投递。
- 修复 Soul 已通过运行上下文快照投递 SELF 后，诊断仍显示未观测到投递的问题。

### 工作台与兼容性

- 规则卡按当前会话和保存版本显示诊断结果。参数未修改时，移出输入框不再触发保存和发布。
- 导入模块时，预览和完成后键盘焦点留在弹窗内。重新选择文件会清除上一次的错误。
- 导入预览和历史检索复用已计算的结果。关闭重复行和跨调用重复检测后，流式输出不再计算行摘要。
- 旧的项目和全局文件提示模板配置仍可读取。要自定义文件提示，请在 `fill: instruction-hint` 的 `params` 中设置 `projectTemplate` 或 `globalTemplate`。插件转换指令消息使用 `messageTemplate` 和 `suffixTemplate`。
- 自行接入 Bridge 的客户端请从 `bootstrap` 或 `instructions` 响应的 `instructions.files` 读取指令正文、版本和读取状态。卡片的 `params` 不再重复携带这些字段。DSH 最低版本仍为 `0.3.0-rc.1`。

## [6.9.0] - 2026-12-23

### 升级前检查

- **工具更名，旧名称不再接受调用。** 升级保留已安装的模块副本。请按下表更新自定义模块、工具名单、规则条件、提示词和委派目标。旧会话里的普通工具申请需重新提交。
- **已启用持续记忆的 Soul 模块会跨项目共享正式记忆。** 升级前请核对每个模块的开关和授权。同一模块下的项目和会话按权限共享正式记录、已采纳学习、已发布摘要和待整理记录。关闭共享记忆会停止新处理，已授权查询仍保留。项目文件和手动登记的历史仍按原授权范围查阅。
- DSH 最低版本仍为 `0.3.0-rc.1`。更新内置模块副本前请备份模块目录，按[资产交换与升级说明](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/v6.9.0/docs/asset-transfer.md)核对预览、私有数据和授权。

| 旧入口 | 新入口 |
| --- | --- |
| `tool_search` | `unlock_tools` |
| `plugin.tool-search`、`engine/tool-search.mjs` | `plugin.unlock-tools`、`engine/unlock-tools.mjs` |
| `module_rules_read`、`module_rules_edit` | `read_rules`、`edit_rules` |
| `module_file_read`、`module_file_append` | `module_read`、`module_append` |
| `module_search`、`module_open` | `search_sources`、`open_reference` |
| `module_variables`、`soul_state` | `manage_variables`、`manage_soul` |

### Soul 记忆与整理

- 在工作台绑定外部知识库时，会为当前模块启用持续记忆，授权写入 `general/` 和 `projects/`。读取已有资料需另行授权。子代理默认只能读取委派范围内的记忆和证据，不能写入、学习或整理。可在「Soul 权限」规则中分别配置。
- 账本支持记录决定、否决依据、成果和修订关系。用 `soul_ledger` 的 `recall`、`resume` 和 `detail` 查主题、续做和详情。缺少受控来源的旧账可由用户逐条预览并授权查阅，不会自动参与学习或整理。
- 点击会话面板的待整理数量或积压提醒即可填入草稿，确认后再发送。`manage_soul pending` 按授权分页列出待整理 ID、概要和版本，`consolidate` 回报实际处理数量、剩余数量及新版本。仅 `published` 表示已发布。`soul_ledger` 的 `view: pending` 仍查未结事项。
- 辅助整理会区分空正文、输出上限、超时等原因。积压清零后移除旧提醒，保留失败记录。删除来源会话后，已登记的正式记忆仍按授权保留，缺失的原文无法回取。
- 工作台可直接编辑 SELF 固定人设。**规则正文随模块导出**，私有 `data/SELF.src.md` 仍会拼在规则正文之前，文件本身不导出。新模板按需查询普通记忆，不再预建或默认扫描旧版编号目录。

### 工具与会话活动

- `unlock_tools` 用 `query` 查找，用 `toolNames` 申请普通工具。随包「工具面收窄」启用 `discovery.releaseIdle`，真实用户回合正常结束后收回当轮未调用的普通工具申请。需要跨轮保留时可关闭该选项。
- PTC 按步骤投递和撤回获准工具的类型声明与说明。支持按服务器展示 MCP 目录并按需查询加载参数，加载与执行权限仍由宿主管理。
- 会话面板可绑定会话或全局变量，规则可按活动状态触发。其他模块读取绑定值需来源明确开放。修复工作台输入时光标跳动、窄栏切换时列表跳动和切换模型后残留旧档位的问题。

### ST 导入与世界书

- 新导入的 ST 局部变量按会话和模块隔离。配套模块可通过 `variableGroup` 共享同一会话的变量，复制或另存为新模块后退出原组。已安装模块沿用原作用域，历史值不自动迁移。
- 世界书保留各自的递归扫描设置。只有最终获准投递的条目才会按动作顺序提交变量变更。

## [6.8.2] - 2026-12-18

### 工具面与 Git Bash

- Windows 用户可以单独启用「Git Bash」模块。命令成功后，终端卡片会收到实际启动目录。指定目录不可用并回退到会话目录时，记录回退后的路径。
- 内置「工具面收窄」只提供规则和工具搜索。白名单仍保留 `bash`、`skill_search` 和 `skill_load`，由提供这些工具的模块控制启停。

### 升级说明

- 升级保留已安装模块的显式配置。要分开管理，请在「工具面收窄」的「配置能力」中移除 Git Bash 和技能搜索，再按需启用「Git Bash」和「技能面收窄」。
- 旧版 `tool-surface` 未声明技能搜索时，升级后不再自动补齐。若需要搜索和加载技能，又想保留完整技能目录，可在模块的「配置能力」中单独添加「技能搜索」。

## [6.8.1] - 2026-12-18

### Soul 模块

- 更新 ECHO 提示和 SELF 模板，提醒模型核对原文、适用范围和后续修订，区分未检索到证据、仍需核实和原文冲突。
- 修正账本说明。`pending` 视图同时列出尚未收口的承诺和搁置事项。完成或取消后，原记录仍保留在历史中。
- 已有的 `data/SELF.src.md` 会保留。需要新版提示时，可对照 `assets/templates/self-template.md` 合并到自己的骨架中。

## [6.8.0] - 2026-12-17

### 升级前检查

- 如果原先用 `modulesEnabled: false` 暂停运行，**升级前请在 DSH 插件管理中停用插件**。旧总开关和对应的 `/prompt-tool` 开关命令已失效。插件加载后，`config.yml` 的启用表决定哪些模块运行。
- 自编模块请检查 `module.yml` 中的 `modules` 数组。装配时遇到重复项、非字符串或首尾带空格的名称会报错，请先修正这些条目。
- 自行接入 Bridge 的客户端请从 `/bootstrap` 响应的 `value.moduleId` 读取当前模块，未指定模块时 `value` 为空对象。请移除对旧设置描述符 `ns`、`value`、`base` 和 `revision` 的依赖。

### 规则与工作台

- 批量启停会检查筛选范围和互斥组。遇到版本冲突时，重新读取并确认后只重试原来的目标，保留其他草稿。修复重试时规则改名导致的计数错误。
- 工作台分开显示规则保存和发布结果。单个模块装配失败时，其他正常模块仍能看到成功结果。模块目录读取失败时会显示错误，避免误报为空列表。
- 窄栏中可从规则列表直接进入详情。动作库按分支预览添加位置，工具名单可分别编辑保留项和排除项。修复平移画布时误选文字和跨节点拖动的问题。

### 工具与模块导入

- 模块读写工具和 Soul 工具的参数声明已将 `moduleId` 标为必填，与原有执行要求一致。
- 导入 SillyTavern 预设时，未指定 `injection_position` 的非系统提示词现在以 `user` 角色插入消息批开头。角色深度提示词仍默认停用，转换报告会说明启用后不按原深度插入。
- `/prompt-tool upgrade` 可识别更多旧版 Soul 内置规则和附件。升级插件不会覆盖已安装的模块。需要更新 Soul 副本时，先预览差异，确认升级后保留私有数据和知识库绑定。适用条件和步骤见[资产交换](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/v6.8.0/docs/asset-transfer.md#升级与降级)。

## [6.7.0] - 2026-12-15

### 升级前检查

- 升级前请保存草稿，升级后刷新工作台。自行接入 Bridge 的客户端请将 `/prompt-configs` 改为 `/instructions`，将 `/describe` 改为 `/bootstrap`。`/mutate` 已移除，部署设置请通过宿主设置修改。`/module-capability` 不再接受 `create-recipe`，请用 `create` 和 `capabilityId` 添加单项能力。
- 技能搜索改为按模块和受众装配。未写 `capabilities` 的旧模块及 `skill-surface`、`tool-surface` 旧副本默认补齐，显式禁用仍生效。其他模块如需插件提供 `skill_search` 和 `skill_load`，且同一作用域没有其他来源，请启用 `plugin.skill-search`。仅在规则正文或工具白名单中写入工具名不会启用该能力。
- 随包「工具面收窄」保留 OPS 0.5.8 的 PTC 目录查询和详情入口。已有副本如需使用，请在 `allow` 中补上 `ops_discover_tool` 和 `ops_tool_info`，保留原有的 `ops_discover_tools`。
- 引擎和插件统一用 TypeScript 构建。脚本请通过 `dsh-plugin-prompt-tool/engine/<路径>.mjs` 导入，旧版模块技能直接读取的七个文件入口仍可用。独立加载入口 `engine/rule-engine.mjs` 及部分内部入口已移除，模块声明中的 `rule-engine` 仍有效。离线校验规则请从 `dsh-plugin-prompt-tool/engine/rule-spec.mjs` 导入 `compileRules`。

### 规则、工作台与数据保护

- 保存多份规则文件或删除规则时只替换 `rules/`，不再复制模块资产和私有数据。若交换中断导致规则目录缺失，只有一份交换备份且校验通过时才恢复它。备份损坏或有多份时保留现场；没有交换备份时才从 `module.yml` 重建。
- 切回工作台时按需刷新可见内容，保留未提交的输入。修复规则改名或读取失败后重试可能误写未选草稿的问题。工具定义已保存但发布失败时，重试只重新发布。
- 即使未启用 Soul 账本服务，通用模块文件工具也不能写入新旧账本路径。只有旧账本时继续沿用；新旧账本并存时，请先核对来源并迁移。

## [6.6.0] - 2026-12-13

### 升级前检查

- 最低宿主版本升至 DSH `0.3.0-rc.1`，配套 Cordis `4.2.0`。仍使用 `0.3.0-alpha.1` 时保留插件 `6.5.0`。自行维护预设或 overlay 的用户请把 `tool-executor-native`、`tool-executor-ptc` 及对应包名改为 `tool-registry-native`、`tool-registry-ptc`。
- 旧模块仍可沿用原有能力配置。交换含 `capabilities` 的模块前，请确认接收端插件提供 `CAPABILITY_CATALOG`。插件 `6.5.0` 无法装配仅使用新目录的模块，单看 `engineCompat` 无法判断兼容性。
- 模块注入动作只接受内置内容策略。若旧模块通过 `strategyDir` 加载外部脚本，请先改用内置策略或声明式规则。规则引擎现在会拒绝条件中的未知字段，请检查受众等字段的拼写。
- 自行接入 Bridge 的客户端请移除对 `meta.officialOrders` 和 `templatePreStepCount` 的依赖。

### 规则与工作台

- 重写规则引擎，统一不同预设下的能力配置。在「模块」中打开「配置能力」，可选择工具、作用范围和装配策略，保存后查看各 Agent 的实际状态。默认复用预设已有工具，新增工具从下一次捕获的步骤生效。
- 首次配置旧模块时，目录会列出原先自动启用的能力。使用目录后，需保留「规则」才能运行规则。移除能力会保留定义和参数。
- 工作台支持从会话活动打开来源模块，按作用域选择宿主能力，筛选前置步骤诊断并返回画布。优化明暗外观、窄栏、缩放和键盘操作。批量启停与重试仅提交所选规则，连续切换总开关保留最后选择。
- 修复复制分支、重复添加模板和删除最外层否则分支时的保存问题。规则 ID 非法时保留草稿。模块卡展示独立能力及模型参数冲突。终端和工作台减少重复读取。
- 可单独回写 `module.yml` 或回写并导出。仅整个 `rules/` 缺失时从最近回写或安装的定义恢复。导出只打包现有可分享内容，不检查缺失附件。
- `after-user` 只跟随真实用户消息。检索按需读取回合位置。撤回最后一个进程控制来源后释放其方法改写，保留其他来源的后续改写。
- 中英文使用指南合并到 `README.md`，长期架构决策按主题查阅。

### 内置模块与工具

- 新安装的「技能面收窄」仅排除 `skill-catalog`。已有模块保留原名单。要改用新行为，请记下原名单，选择「仅排除」并填写 `skill-catalog`。降级前恢复旧版支持的过滤方式。
- 修复专用 PTC 入口访问私有绑定及 Ultra 识别独立子代理的问题。显式拒绝仍生效。「工具面收窄」的新常驻项为 `ask_user_question`、`list_subagent_models`、`subagent`、`subagent_fork`、`list_agents`、`send_message`、`wait_agent`。已有副本按需手动添加。

## [6.5.0] - 2026-12-12

- 最低支持 DSH `0.3.0-alpha.1`。使用 DSH `0.2.3-alpha.4` 的部署请保留插件 `6.4.0`，使用 DSH `0.2.2-rc.2` 的部署请保留插件 `6.3.1`。适配多执行主机、部署人设热更新，以及从回退或派生会话装配人设与记忆的行为。
- 仓库开发环境改用 DSH 适配器声明的 `pi-ai`，升级宿主时无需同步插件侧补丁。直接用此环境调用 Gemini 的 OpenAI 兼容接口时，工具执行后的下一次请求可能因缺少 `thought_signature` 返回 HTTP 400。通过 npm 安装插件的用户继续使用宿主提供的模型适配器。
- 会话面板和标题栏会话岛可显示 Soul 辅助整理与维护进度，重连后显示最新状态。在面板中可查看用量、耗时或失败详情，打开来源模块的规则列表，并停止本会话中仍可取消的任务。[会话面板](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/v6.5.0/docs/ui-architecture.md#会话面板与会话岛)
- 会话事件序号和活跃时间使用宿主会话状态，离线历史按页读取。取消检索、原文回取或索引刷新时会中止后续读取。工作台支持进程级 `ptc-disable-node-api` 规则，PTC 工具使用绑定主机并传递取消信号。[宿主控制](https://github.com/Czerror/dsh-plugin-prompt-tool/blob/v6.5.0/docs/subsystems/engine-host-controls.md#进程控制与宿主权限)
