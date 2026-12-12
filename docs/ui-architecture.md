# Web 客户端 UI 结构框架

## 按任务查阅

- [关闭工作台会不会发请求？](subsystems/ui-lifecycle.md#入口与关闭行为) 查看 Slot、桌面接入、可见性与诊断。

<a id="52-画布导航模块与规则"></a>
- [画布如何筛选、创建和排序？](subsystems/ui-workbench.md#画布导航模块与规则) 查看工作台导航、规则编辑器和模块操作。

- [保存失败如何恢复？](subsystems/ui-editing.md#保存保护) 查看首屏、草稿、保存应答、冲突及导入确认。
- [请求如何选择模块和验证权限？](subsystems/ui-bridge.md#模块主语策略) 查看共享载荷、传输和信任边界。

<a id="121-契约测试"></a>
- [改控件、文案或样式要验收什么？](subsystems/ui-controls.md) 查看共享交互、键盘焦点和浏览器验收。

## 分层与依赖方向

| 层 | 责任 | 可以依赖 | 不应依赖 |
|---|---|---|---|
| index.ts | 声明 inject、构造宿主适配面、注册工作台 | app/workbench、data、shared | 具体页面、业务卡片、CSS 细节 |
| app/ | Slot owner、工作台壳、页面组合 | features、data、ui、官方槽位类型与注入面 | host 内部实现、另一套导航/状态框架 |
| features/ | 单一业务领域的视图、瞬时状态和领域 helper | data、ui、自己的 CSS | 其他 feature 的内部文件、slot 注册 |
| data/ | bridge、Fields、store facade、保存与纯逻辑 | shared contract、React hooks（仅 hook 文件）、纯 engine `.mjs`（无宿主 import；如 `rule-facts` / `audience`） | React 业务视图、feature 组件 |
| ui/ | 只接收 props/callback 的共享呈现和交互 | React、同层 helper、插件 CSS | store、bridge、data、features、宿主 DOM |
| shared/ | client/host 共用的字段、路径和载荷契约 | 标准 TypeScript | 任一具体 UI 实现 |

跨领域视图在 `app/workspace/pages/` 组合，业务页面复用 `ui/` 的控件与宿主主题 token。feature 间只通过各自的公开依赖面协作。相对 TypeScript import 保留 `.ts` 或 `.tsx` 扩展名。

## 状态所有者

`native-workspace-state` 管理入口和会话浏览状态。`WorkspaceStoreOwner` 管理插件级字段、目录、模块草稿和保存队列，指令正文按 `contextId` 隔离。模块编辑目标由当次请求声明，官方会话预设由宿主持有。页面只订阅所需字段，业务视图把显式值和回调传给共享控件。

## 会话面板与会话岛

宿主提供 `sessionPanelActivities` 时，客户端注册「提示词工具」分栏（`prompt-tool`，顺序 350）。标题栏会话岛使用同一分栏的状态。宿主持有某个会话的观察对象时，首个订阅打开活动流，最后一个订阅释放连接。连接和停止协议见[会话活动](subsystems/ui-bridge.md#会话活动)。

Soul 辅助整理显示在发起会话及其关联根会话，悬停可看阶段、用量和耗时。路由不可用时显示需处理状态。一次整理结束后，达到提醒阈值且尚未清空的积压继续显示为待处理，面板同时保留本次任务结果。索引与 SELF 维护显示在执行该周期的会话，区分等待空闲、刷新、完成、取消和失败。点击活动行默认在右侧栏打开来源模块的规则列表。带有来源模块且未指定主面板的活动，行末另有「在主面板打开来源模块」按钮。按钮从当前会话已订阅的活动中查找来源，打开后收起浮动面板。在面板确认停止后，宿主取消对应任务或维护周期，后续维护仍按模块配置调度。
