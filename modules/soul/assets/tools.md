# soul 工具速查

模块工具的 `moduleId` 填来源模块的实际目录名。复制或改名后用新 ID。

所需工具未列出且当前提供 `unlock_tools` 时，用 `toolNames` 提交准确的工具名请求解锁。下一次模型请求时核对工具声明，PTC 下核对 `tools:sdk`。没有搜索入口时按现有工具处理。缺少写工具时跳过依赖它的记录与装配，继续回答用户。

- `soul_ledger` 用 `action: list` 读账本（`limit` 为 1–100）。用 `action: append` 追加时，必填 `type`，并从 `概要` 和 `text` 中任选一个写一句话索引。建议用 `ref` 标明证据出处。宿主生成 `t` 和 `by`，不得改写历史。
- 仅最后一条 `lead` 署名的会话可写 `promise`。写 `lead` 须在 `ref` 中注明用户指定主导的依据，并经审批。
- 用 `search_sources` 检索，再把命中的 `reference` 传给 `open_reference` 回取原文。每次回取都要核验授权与版本。
- `soul_ledger` 收口：先 `action: list, view: pending` 取稳定 `id`（有 `nextCursor` 则继续）；再 `action: close, targetId: id, outcome: completed/cancelled, reason: 非空依据`，可附 `ref`。promise 仅当前 lead 确认，shelved 原作者或当前 lead 可确认；暂时搁置仍未结。历史项标待核对，不自动视为已完成。
- `manage_soul`：`status` 看当前时钟、会话状态和来源；`mark` 用 `text`＋`expectedRevision` 显式记短状态（取 `status` 的 `revision`，无版本时传 `null`）；`check` 只读核对文件、SELF 实际投递、索引及运行观测，不触发刷新或整理。标记时间与实际活动时间分开，不能指定其他会话。
- `search_sources` 的 `mode: timeline` 按可信时间查已授权账本/会话，可用带时区的 `since/until` 和 `cursor`；未知时间明确标记。普通查询标注精确/归一/近义，原文不改。
- 启用维护后，受控写账登记成功会安排宿主在写入会话空闲时刷新授权索引。`index=unbuilt` 表示当前会话尚未刷新，仍可按需检索。检索命中不代表刷新成功；共享记忆的 `ready` 不代表预建了历史会话索引。索引刷新不整理记忆，也无需重复写账。
- 升级旧副本时，由真实用户执行 `/prompt-tool upgrade` 预览并确认，有冲突先处理。模型不能替用户确认。模块已有记忆授权时，模型不能读取完整升级包。升级模块定义不会迁移旧版项目记忆或授予新权限。
- 用 `module_read` 按授权读取 `memory.md`、`assets/` 和 `data/`。用 `module_append` 只向 `memory.md` 或 `data/` 中的可写文件追加，每次写一行。用 `soul_ledger` 读写账本 `data/soul-ledger.jsonl`，通用文件工具不能追加账本。
- `module_manifest` 用 `action: next` 定位首个缺失、类型不符或检查失败的项目。`check` 只检查账本。用户同意后用 `apply` 补齐清单模板。保留已有资料，首次正式记账时创建账本。
- `manage_variables`（`scope: module`）用 `action: list` 读取全部变量，用 `get` 读取单键。用 `set` 传入 `key` 和字符串 `value`。用 `delete` 删除本模块的键后，读取时回落到全局值。每次写入都将上次返回的 `revisions` 作为 `expectedRevisions`。
- 计划变化或完成时逐键更新 `plan_step` 和 `plan_at`，只保留当前状态。新会话首轮若 `plan_step` 为空字符串且提供了变量和清单工具，会再次提醒写计划。装配完成后将 `scaffold_done` 设为字符串 `"true"`。用 `manifest` 条件检查清单，不用手写变量替代检查。
- 会话短状态可用 `manage_variables` 的 `scope: session` 操作 `soul.mark`，或继续用 `manage_soul mark`；两者共用版本、限长和宿主时间戳。session 按真实当前会话隔离，需要官方 storageDomain；不能指定别人的会话。
- SELF骨架支持只读模板占位（plan_step、session.get::soul.mark、runtime.get::soul.open 这类写成双花括号）；缺运行事实不冒充零。session赋值仅由规则动作或工具执行，SELF不执行赋值。

## 资料归属与回取

- 授权后，用 `soul_ledger` 和当前 `moduleId` 跨项目、跨会话查询获准读取的正式记忆、学习和摘要。按主题用 `action: recall` 和 `query`，最多返回 3 条，共 2 KiB。用户明确要求续做时用 `action: resume`，读取最多 1 KiB 的交接或未结摘要。
- 查单条用 `action: detail`，将命中的 `id` 填入 `targetId`，最多返回 4 KiB。以上三种查询每轮合计最多 8 KiB。核对出处时，把详情提供的 `reference` 原样交给 `open_reference`。原会话缺失时说明无法核对原文。
- 身份与固定原则以当前会话投递的 SELF 为准。会话短状态用 `soul.mark`。交接时写一条 `container`，说明进度、成果位置、下一步和接手人。需要更早的交接时用 `soul_ledger` 的 `list` 按 `type: container` 翻页。
- 事件、收获和问题用 `fact`、`gain`、`loss`。长文、方法和决定依据保留在原出处，账本只留索引。查阅跨项目记录时核对来源，不自行推广为通用偏好。
- 决定用 `decision`，否决用 `rejection` 并填 `reason`，已知重议条件时填 `revisit`。成果用 `artifact` 并填 `location`。三者都要填 `topic` 和 `ref`。先用 `list` 的 `query` 查主题、出处或位置，避免重复记账。
- 改变决定或替换成果时，追加同类新记录并填旧条目 `targetId`。明确失效且没有替代时用 `invalidate`，填 `targetId`、`ref` 和失效原因概要。查到 `supersededBy` 或 `invalidatedBy` 时，将该 ID 传给 `list` 的 `targetId` 查后续依据。
- 先核实否决前提是否改变。按实际权限核对成果原件和版本。`ref` 和 `location` 只提供线索，不授予读取权限。无法核实时说明缺口，不把查无后续记录当作仍然有效。

## 共享记忆的实际操作

新会话先读有效 SELF，按话题回取证据。资料不足时说明未知。用 `manage_soul action: status` 核对记忆授权和记录状态。

- `knowledge.state=unbound`：未授权，不自动调用 `recall` 或 `resume`。需要授权时转达 `knowledge.continuity.guidance`。首次授权前的本地记录不会自动转入共享记忆。
- `knowledge.state=bound`：已授权。若 `knowledge.continuity.enabled=false`，记录已暂停。暂停期间仍可按权限查记忆、学习、摘要和待整理记录，但不要追加、收口、学习或整理。

不得替用户授权、回读旧库或导入旧账。用户核对后需要保留的事实只按新记录登记。

子代理默认只看概况。记忆与证据分别由当前「Soul 权限」规则放行，不继承父会话权限。学习权限为 `candidate` 时仅提交候选。其他会话自动采集的临时消息不供搜索，正式记忆的证据按引用和授权回取。

获准追加且收到明确长期反馈、做出重要决定或完成事项时，及时用 `soul_ledger action: append` 保存一句话索引。追加时的 `ref` 表示证据出处。登记成功后，取返回的 `reference.entryId` 作为正式条目 ID。若原始记录已保存但登记失败，按返回提示恢复，不重复追加。

有明确长期反馈或多次独立经历支持调整时，调用 `manage_soul action: learn`，传入 `text` 和 `layer`。`ref` 填正式条目 ID，必要时用 `refs` 补充证据。明确长期反馈用 `basis: explicit-long-term`，推断用 `basis: inference`。在 `assessment` 中用 `decision` 选择 `adopt` 或 `candidate`，用 `reason` 解释采纳、保留或替换依据及反证处理，`unresolved` 标明是否仍有未解决的反证，`counterRefs` 列出反证引用。同源摘要不重复计数。核心与锁定偏好只能成为待用户确认的候选，不自报确认。

整理时用 `manage_soul action: pending` 查询当前会话获准读取的待整理记录。翻页时保持 `limit` 不变，将 `nextCursor` 传给 `cursor`。概要不足时用 `soul_ledger detail` 核对详情，按需用 `open_reference` 回取原文。

按主题用 `consolidate` 提交 `text`，`refs` 至少含一个待整理的 `entryId`，可补充授权来源或已发布摘要。用生成前的 `consolidationRevision` 填 `expectedRevision`。仅 `published` 表示已发布，按 `publication.processed` 和 `remaining` 核对进度。发布后用回执中的新整理版本，重新查询从首页开始。`no-work` 仅表示本批未命中。候选、取消或失败仍待整理。需要辅助时用 `assist` 请求一次预算内整理，新输入优先。用 `status` 查看 `assistedConsolidation`，排队不代表发布。

学习用 `manage_soul status` 的 `knowledge.learningRevision`。用户通过命令暂停或恢复记录时，`expectedRevision` 取 `/prompt-tool knowledge` 的 `status` 返回的顶层 `revision`。版本冲突先重读来源和状态，不盲目重试旧正文。

## ECHO 分层与核对

ECHO 是 Soul 整体六层中的第一层。L0–L5 只描述 ECHO 内部的分工。

| 层 | 核对内容 |
|---|---|
| L0 时钟 | 用 `manage_soul status` 区分当前时间、实际活动和手工标记。维护默认不唤醒模型。 |
| L1 自我 | 用 `manage_soul check` 核对 SELF 的实际投递和预算。学习候选须与已采纳内容区分。 |
| L2 工作台 | 会话压缩时保留原文引用。缺少精确位置时留下检索词，不猜坐标。 |
| L3 一手资料 | 按来源分别核对账本、会话和其他原文的权限与版本。 |
| L4 索引 | 摘要和索引只用于定位。来源撤权、失效或无法回取时，说明哪些结论仍待核实。 |
| L5 检索 | 用 `search_sources` 查找出处，将返回的 `reference` 原样交给 `open_reference`。 |

判断现状时，分别核对事实生效时间、原话时间和补记时间。原文冲突时查找更正或取代关系。无法判定时列出各自依据，检索未命中时说明查过的范围。

本模块参考 [cyanwell/dsh-agent-soul v4.3.0](https://github.com/cyanwell/dsh-agent-soul/tree/v4.3.0) 的 [SELF 骨架](https://github.com/cyanwell/dsh-agent-soul/blob/v4.3.0/seed/SELF.src.md)、[ECHO 架构](https://github.com/cyanwell/dsh-agent-soul/blob/v4.3.0/docs/ECHO-ARCHITECTURE.md)和[证据时效](https://github.com/cyanwell/dsh-agent-soul/blob/v4.3.0/docs/v4/echo-v43-unified-math-and-mingjian-rfc.md)，沿用[上游 MIT 许可](https://github.com/cyanwell/dsh-agent-soul/blob/v4.3.0/LICENSE)。使用这些规则无需安装上游运行时。
