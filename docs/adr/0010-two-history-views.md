# 会话历史的两个视图与消费点归属

状态：已采纳，2026-10-10。

## 决策

引擎新增唯一的历史读取入口 `engine/history.mjs`，给出两个**互不替代**的视图，由**消费点按各自语义选择**：

| 视图 | 入口 | 语义 |
|---|---|---|
| 当前可见上下文 | `currentEvents(session)` | 按宿主 surface 的有序节点取事件；被压缩或位置替换**遮蔽**的节点不在其中 |
| 完整历史 | `historyEvents(session)` | 本会话全部 durable 事件，按 log 序 |

- 宿主的 `Session.surface` 是派生模型历史的唯一来源。插件只做**鸭子类型**读取（`session?.surface?.nodes`），不引入依赖或类型声明；`surface.nodes` 存的是 log seq，一次快照加索引即可映射——不折叠、不用已 deprecated 的 `eventAt()`。
- **判据**：一个消费点读的**每种事件类型**是否属于 surface 承载集合（`SURFACE_MESSAGE_TYPES`，真值源是宿主 `packages/core/session/src/surface.ts` 的 `SURFACE_EVENT_TYPES`）。surface 只承载消息事件——`tool/call`、`turn/start`、`step/end`、`compaction/end` **永远不是** surface 节点。
- **降级**：宿主缺 surface（或 `nodes` 非数组、节点越界）时 `currentEvents` 退回完整历史，等价于迁移前的行为。
- **不变量**：缓存与增量路径的**失效条件必须与它读的视图一致**——否则同一会话会出现「一直挂着」与「重启后」两种结论。本轮的三个缺陷（`count` 增量推进轮号、锚定确认的永久记忆、去重 memo 不随压缩失效）全部出自这条不变量被破。

## 消费点归属

见[历史读取与去重](../subsystems/engine-rules.md#历史读取与去重)。

## 取舍

- **不把 seq 去重放进读取层**：只有按条数计数的消费点需要它，三处的过滤条件各不相同（`anchor` 只看 assistant 消息、`st-render` 只看 `tool/call`、`count` 看全部）——抽共享函数要带 predicate，比各自几行更长。
- **不为「统一入口」抽大接口**：判定（`identityHit`）与缓存键（带 `replaceGeneration` 戳）是两种用途，装配侧的告警问的是「声明」而非「实际」，硬拉一个接口会把不同的东西绑在一起。
- **`count` 按信号分视图**而不是整体迁移：这是「surface 只承载消息事件」的直接后果，不是妥协。

## 后续

- 同步宿主的消息事件集合。普通 replace 也会推进代次，压缩重置须取得压缩边界 seq。
- `engine/actions/content.mjs` 的 anchor-notice 解析器缓存接不到成功压缩的信号，压缩后其 `source.summary` 措辞可能滞后——只影响文案，不影响注入与否。

## 与历史决策的关系

[ADR-0007](0007-unified-condition-action-rules.md)
