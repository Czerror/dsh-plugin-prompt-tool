# Settings Bridge 契约

[JSON 顶层字段](../../src/shared/bridge-request-shape.ts)

## 模块主语策略

`x-module-id` 是唯一目录目标。`readSubjectHeader` 区分合法 ID、完全缺席及非法值；空白、重复头、非字符串、超长及非法字符均为非法值。`bridge-runtime.ts` 在事务边界通过后统一返回 400 `module-identity-invalid`，覆盖任一端点策略。

[BRIDGE_SUBJECT_POLICY](../../src/shared/bridge-contract.ts) 驱动客户端类型与服务端归属判定。`required` 调用必须给模块 ID，服务端缺头返回 400 `module-dir-unavailable`；`optional` 允许省略，按各端点处理；`none` 的合法主语头会被忽略。声明不到有效目标时，模块端点不回退到启用集合首项或包内同名模块。

`subjectGate` 按顺序执行主语要求、用户目录写权限（拒绝为 403 `module-readonly`）、定义及层配置形状、读取声明和两次身份校验。`moduleDelete` 与 `mutate` 跳过形状校验以允许删除坏模块及调整总闸。头与载荷不一致返回 400 `module-subject-conflict`，解析目录或载荷与当次目标不符返回 409 `module-changed`。形状豁免仍执行身份校验。

按 `DECLARED_SECTIONS` 约束有主语的读取，未声明节返回 400 `module-not-declared`，坏定义沿既有错误返回。全局变量读取可跳过声明校验。写入建立所需节，不要求既有声明。客户端读取 `meta.modules[].declares` 与 `/bootstrap` 的声明投影，按节决定发不发读请求，未声明时渲染空内容并提供创建。写入身份确认由 `expectedModuleId` 承担，目录仍按请求头选择。

Agent 模块工具声明显式 `moduleId`。TUI 的 `/prompt-tool module <模块id>` 及单命令的 `module <模块id> …` 设定发起命令的 Agent 内存主语，单命令前缀覆盖并建立新主语。无主语时拒绝；`src/runtime/tui.ts#sessionSubjects` 持有值，按 Agent 隔离。

## 传输与信任边界

bridge-transport.ts 只负责 HTTP/Blob 传输和结果 shape guard：

    成功：{ ok: true, value, ...可选扩展 }
    失败：{ ok: false, code?, message?, conflicts? }

JSON 端点经 [`bridge-transaction.ts`](../../src/runtime/bridge-transaction.ts) 注册。事务核对 loopback、Host、Origin、POST 和请求体形状。若提供 Origin，须为 HTTP 或 HTTPS 的 loopback 来源且端口与 Host 一致。事务先判 403 与 405，再校验主语头；通过后由领域 handler 执行业务判断。

JSON bridge 的统一上限为 32 MiB；原始文件上传独立限制为 64 MiB，避免 base64 膨胀。transport 不解析 feature 数据，也不拥有 Fields。

宿主尚未就绪或路由未注册时，HTTP 层可能返回空体或非 JSON 响应；transport 统一转成 `ok: false` 的可诊断桥接错误（含 HTTP 状态码），不把原生 `response.json()` 异常透传给 UI。

禁止将 secrets、token 或大文本放入 settings descriptor。

创建或修改规则时，非法文件标识返回 400 `rules-invalid`。版本冲突仍返回 409。读取设置描述符时，冷请求复用本次脱敏结果里的默认模型。描述符缓存命中时仍读取当前模型。

`/context-activation-diagnostics` 的可选 `preStep` 只来自请求会话的内存快照。动作记录只含模块、规则、动作 ID 和结果；批次可附真实轮次与步骤。无存活会话或没有结果时不返回该字段。诊断不包含文本正文、工具参数、变量值或异常原文。

## 会话活动

活动路由使用前缀 `/api/prompt-tool/settings`，以真实会话 ID 定位。两条路由共用 loopback、Host 和 Origin 校验。

| 请求 | 结果 |
| --- | --- |
| `GET /session-activities/stream?sessionId=…` | SSE 的 `snapshot` 事件首先返回当前会话的完整活动列表，随后在列表变化时发送新修订。客户端在同一连接内按修订号去重，重连后采用新连接的首个快照。每个快照最多 64 项，空闲连接以注释心跳保活。 |
| `POST /session-activity-stop` | JSON 载荷含 `sessionId` 和快照中的完整 `itemId`。宿主核对该生产者在请求会话中仍将此项列为可停止，再调用其停止回调。在该会话中已移除或已撤回可停止标记的条目返回 `value.stopped: false`。 |

生产者从 Cordis 获取 `SESSION_ACTIVITIES_SERVICE` 对应的服务，调用 `registerProducer` 注册会话查询、变更订阅及可选停止回调。注册返回的释放函数应绑定到生产者的 Cordis 作用域。最后一个订阅退出后，宿主释放该会话的快照缓存。快照可携带阶段、来源、简短说明、用量、模块导航目标和停止能力。取消逻辑保存在宿主。详见[路由实现](../../src/runtime/routes/session-activities.ts)与[活动载荷](../../src/shared/session-activities.ts)。
