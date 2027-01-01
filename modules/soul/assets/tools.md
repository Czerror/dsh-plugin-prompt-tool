# Soul 使用的模块工具

每次调用填写来源模块实际的 `moduleId`。运行时按声明提供工具。账本只追加，作者与时间由运行时填写。

## 记录与回取

- `write_data append` 传 `type` 与 `text`，用 `ref` 标明出处，附加信息放在 `data`。决定、否决和成果分别用 decision、rejection、artifact。只有用户指定主导时才记 lead。
- 承诺和搁置事项用 promise 和 shelved，均传 `pending: true`。交接用 container 并传 `handoff: true`。
- `read_data list` 按 `query` 查历史，`view: pending` 查未结。翻页保持筛选和页长，用返回的 `nextCursor` 作为 `cursor`。版本变化后重新查询。
- 取代时在 append 指向旧 `targetId`，声明失效再加 `invalidate: true`。确认完成或取消后用 write_data 的 close 传 `targetId`、`outcome` 和 `reason`，保留旧记录。
- `read_data recall` 按主题查找，`resume` 续做，`detail` 按 `targetId` 核对详情。有原文时将 `reference` 原样交给 `open_reference`。另可用 `search_sources` 查模块资料和会话。原文缺失时说明依据缺口。

## 状态与整理

- 指定 `resource: variable`，用 `read_data` 的 list 或 get 读取 session、module 或 global 范围的值。用 `write_data` 的 set 和 delete 提交，使用返回的 `revisions` 作为 `expectedRevisions`。普通文件指定 `resource: file` 和路径 `path`，读取用 `read_data`，追加用 `write_data`。
- 用 `read_data status` 查看状态，check 核对实际投递。pending 返回待整理条目及 `consolidationRevision`。用 `write_data` 的 consolidate 传 `text`、条目 ID 数组 `refs` 和对应 `expectedRevision`。write_data 的 assist 会把待整理记录提交给所配置的辅助模型。
- write_data 的 learn 用 `ref` 引用记录 ID，填写 `text`、`layer` 和来自 `knowledge.learningRevision` 的 `expectedRevision`。Soul 使用 expression、judgment、experience 等分类。默认只提交候选。明确积累了长期依据时才用 `assessment.decision=adopt`，说明理由并核查反例。
