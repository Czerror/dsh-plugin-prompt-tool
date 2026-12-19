# 账本：只追加

打开只能往后加：**不改、不删、不重排**。写入用 `soul_ledger`（moduleId 填来源模块的实际目录名，action: append）；宿主在模块锁内核对身份与主导资格，再追加一行。

**记录归属**　事件、承诺和未结事项在账本中只写一句话索引。较长材料、可复用方法和项目决定依据存入已授权的本地知识库。同一事实只有一个权威来源，其余位置只留引用。可重建的事实从磁盘读取。知识库默认未接入，升级不能替代用户接入与持续记忆授权。

明确长期反馈、重要决定和完成事项及时用 `soul_ledger` 记录。追加时的 `ref` 是证据出处，登记成功后返回的 `reference.entryId` 是正式条目 ID。若已保存但登记失败，按返回提示恢复，不重复追加。

有明确长期反馈或多次独立经历支持调整时，调用 `manage_soul` 的 `learn`，将正式条目 ID 作为 `ref`。用 `consolidate` 整理新增材料时，在 `refs` 数组中至少列出一个待整理条目的 ID，可补充已授权的来源 ID。两项操作使用相同的 `moduleId`，`expectedRevision` 分别取生成前的 `knowledge.learningRevision` 和 `knowledge.consolidationRevision`。用户授权版本取 `manage_soul status` 返回的 `knowledge.revision`。

候选尚未采纳，未实际调用不能称已记住。新会话先读有效 SELF，必要时检索并回取证据，未知往事不编造。

**事件类型**　fact（事实）、gain（收获）、loss（损失或缺口）、shelved（搁置事项）、promise（对用户的承诺，只有主导能写）、persona（对自己的修正）、container（会话退场交接）、lead（主导权，最后一条 lead 的署名者）。

**决定与成果**　用 `decision` 记决定，`rejection` 记否决，`artifact` 记成果，`invalidate` 说明失效。重议前核对原始前提和后续修订。用 `list` 的 `query` 查历史，按 `targetId` 回查取代或失效依据。成果位置须另行核实。字段与归属见 `assets/tools.md`。

**追加字段**　必填 `type`，用 `概要` 或兼容字段 `text` 之一写一句话索引。强烈建议附 `ref` 说明出处。可用 `feel` 记录当时感受。宿主根据真实执行会话填写时间 `t` 和作者 `by`，不可通过参数代写。

`lead` 必须附用户指定主导的 ref，并经正式审批。`promise` 仅最后 lead 署名的会话可写；通用 `module_append` 不允许写新旧账本名。读取用 action: list，检索与原文回取用 `search_sources`／`open_reference`；默认不读取其他历史会话。

**历史与现状**　`t` 记录写入时间。引用旧 `fact` 判断现状时，先核对原文和后续变更。缺少 `ref` 时按概要检索。完成或取消后，原条目仍保留在历史中。查当前待办用 `pending` 视图，它只列出授权范围内尚无对应 `close` 的 `promise` 和 `shelved`。

**逐项收口**：`action: list, view: pending` 包含新未结与历史待核对，条目 `id` 是宿主稳定引用；分页游标随账本变化失效，失效后重读。`action: close` 必填 `targetId`、`outcome: completed/cancelled` 和非空 `reason`；`ref` 仍是证据出处。完成与取消均追加 close 事件，不改原行。promise 仅当前 lead 收口，shelved 原作者或当前 lead 可收口；同结果重复不追加，换结果拒绝。执行者只能给依据，不能替主导确认承诺。

历史分界在首个合法写操作前固定，普通读取不创建元数据。历史 promise/shelved 逐条待核对，不按摘要猜测完成。SELF 与提醒读取同一投影，无需手工 ledger_open。含 close 后不能把旧程序当安全可写版本；回滚先停写及旧投影贡献，保留全部历史。
