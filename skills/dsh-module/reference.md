# 模块作者参考

先定位实际插件包根。技能副本、当前工作目录和已安装模块目录可能分属不同位置。下列入口随包发布，优先读取当前安装版本。只读核对时不要导入来源提供的脚本。

## 契约入口

从能解析安装包的项目导入 `dsh-plugin-prompt-tool/engine/<路径>.mjs`。下表省略包名前缀。旧技能直接引用的七个物理入口由构建转出，不要另行复制引擎或依赖内部构建文件名。

| 问题 | 从包根查询 |
| --- | --- |
| 条件、动作、组合、执行点与宿主控制 | `engine/rule-spec.mjs` 的 `getRuleEditorMeta()`，规则工具返回的 `meta` |
| 哪些字段合法、何时生效 | `engine/actions/catalog.mjs`，`engine/conditions/index.mjs`，`engine/conditions/subject.mjs` |
| 插入位置、策略与字段组合 | `engine/schema.mjs` 的 `getEngineMeta()` |
| 宿主能力的作用域和取值 | `engine/host-control-catalog.mjs` 及它引用的校验器 |
| 能力与工具 | 包主入口的 `CAPABILITY_CATALOG`、`parseCapabilities`，以及 `modules/` 中的组合 |
| 共享参数 | 工作台参数信息及包主入口的 `SETTING_DEFINITIONS` |

源码中的能力与参数定义在 `src/shared/capabilities/`。新模块用 `capabilities`，如 `{ use: official.filesystem, tools: [read], audience: main }`。按目录选取 `mode` 和 `with`。使用能力目录时，运行规则须声明 `plugin.rules`，自定义工具须声明 `plugin.custom-tools`，使用委派时还需确保目标工具在相同作用域可用。保存工具内容不授予能力。旧 `modules` 继续可用，同一能力只能选一种声明方式。共享参数沿用已有键名，新增项使用目录中的规范名。

停用能力用 `mode: disable`，保留行级配置和内容。`skill-surface` 会自动补齐未声明的 `plugin.skill-search`。未写 `capabilities` 的旧模块也有此行为，`tool-surface` 除外。

## 条件与事实

先确定事件，再选该事件能提供的事实。按子代理任务文本分档，用前置步骤、子代理受众和本批真实用户消息。子代理开始事件只提供事件身份。工具结果在执行之后才可用。普通消息匹配和会话去重依据模型当前可见的上下文，压缩后可能再次投递。工具调用与轮次统计看持久历史。

缺事实时条件可能不可用，取反也不能放行。互斥组控制显式启用，激活候选组只控制本次选择。

## 动作与执行点

动作按同一执行点内的声明顺序执行，分支节点写 `if/then/else`，不要在带 `kind` 的动作上附加分支。执行点由动作决定，注入动作优先使用自己的 `config.layer`。

过滤消息只需排除指定来源时使用 `blockKinds: [skill-catalog]`。`sources` 仅保留名单内消息，`keepKinds` 还保留原批次。三者互斥。`blockPlugins` 可独立按插件身份屏蔽。

收窄工具用 `tool-visibility`，显式拒绝优先。按需发现还要声明相应搜索能力。命中搜索结果不等于已经解锁，下一次请求核对实际声明。MCP 工具依照宿主授权和对应服务器的加载方式提供。

## 注入层

`after-user` 只跟随真实用户输入，本批没有目标就跳过。修改请求、输出流或工具结果时选择相应动作。完整替换系统段或抑制运行上下文属于固定注册效果，不能放进动态分支。

需要先投递锚句再等待确认时，只用条件包住后续动作。`anchor.after.action` 指向本规则内独立投递的动作，避免自引用、循环、合并投递和身份歧义。见 `templates/16-custom-fallback.yml`。

## 参数与宿主控制

共享参数按 `storageLayer` 写入 `layerSettings.<层>.<键>`，显示位置不能决定磁盘路径。模块显式值优先于全局值。`moduleConfigs` 保留行级配置。同一受众的温度和输出上限合并为一条请求规则。若已显式声明同 ID 规则，即使该规则已停用，也会跳过这一组参数。模型与推理强度由宿主在步骤前确定，子代理通过 `official.subagent` 的选模能力在委派时按授权选择。

先核对 `getRuleEditorMeta().hostControls`。进程级能力要求 `executionScope: process` 且不能依赖 Agent 条件。审批、文件、沙箱和委派设置必须取得相应授权。保留官方预设提供的工具，不重复声明。

## 工具与数据所有权

读写已有模块时显式提供 `moduleId`。`module_import` 用 `targetId` 指定目标，不接受 `moduleId`。按实际工具声明核对读写范围、版本和所需能力。指令正文只在原文件中授权编辑。知识库绑定、撤权和学习确认由真实用户操作。检索与回取须核验项目、来源和版本。

- 通用文件工具不覆盖文件。声明 `plugin.module-memory` 后，用 `module_memory` 追加、修订、收口和回取自定义记录，用 `manage_memory` 整理。未结与交接分别传 `pending: true` 和 `handoff: true`。不要直接追加账本文件。
- 清单初始化只补缺失项。用户资产优先，仅缺失时回退同 ID 内置资产。空文件是有效覆盖。`memory.md` 和 `data/` 不从包内补取。
- 变量先读取版本再写，`global` 影响同一安装的所有模块，`session` 限真实会话。写会话变量须等待持久化。

## 人设与变量

用 `persona` 动作声明人设。省略字段才继承，空串阻止该字段继承。布尔选项冲突时拒绝候选。

裸变量依次查会话、模块、全局。空串有效，删除后才回落。`inject-text` 模板赋值须开启 `config.params.templateEvaluation`。`persona` 的 `prefix` 和 `suffix` 直接求值，启用变量后可在运行时写入模块或全局变量，不能写会话变量。变量缺失时，`get` 也会写入非空默认值。每个模板只写一个持久范围，提交时复核所有已读和已写范围。运行事实、预览和扫描只读。重试发布时不重放赋值。

## 上下文激活

用 `context-activation` 声明。区分本批消息与可见历史。检查扫描深度、常驻项、主副键、分组和递归条件，按 `engine/context-activation.mjs` 核对选择过程。未命中先看诊断，不通过扩大授权来补足不可见来源。

## 导入与旧格式

工作台或 `module_import` 先预览再确认。核实来源、顺序组、目标、覆盖范围和转换报告。工具提交时保持文件与选择不变，分别将 `sourceDigest`、`previewRevision` 传入 `expectedSourceDigest`、`expectedPreviewRevision`。冲突后重新预览。新模块默认停用。外部脚本不执行。保留原始材料。ST 转换的 `pre-step` 消息只用 `user`，原角色仅作来源记录。

旧格式只在授权备份后显式处理。世界书转换为上下文激活，人设转普通规则，动作局部变量提升到模块时先解决同名冲突。核对空值、受众、启停和顺序。保留未知资产、记忆及来源证明，不直接删除私有标记后分享。
