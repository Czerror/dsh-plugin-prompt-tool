# 宿主控制动作

[能力目录](../../engine/host-control-catalog.mjs)定义字段和默认值。

## Agent 级控制

### 工具结果裁剪

`compaction-tool-result-pruner` 按宿主解析的官方构造器身份发现全部存活 Fiber，并在各 owner 自己的 Context 等待、门控原 Pruner；正式 standard 组合内层 isolate 不影响发现。就绪与停用资格按当前 Agent 的官方 scope 和真实 session 身份核对，其他 Agent 的 owner 不提供就绪。晚到或重挂后在后续正常装配重判，释放立即使旧门控失活。规则解除后下一次官方扫描恢复裁剪，仍在当前上下文里的旧工具结果也会被扫描。第三方外层包装保留。

### 系统段与上下文正文容错

`host-control / message-shape-guards` 的 `value` 为 `true`。普通装配只对受支持的系统段和上下文正文做局部容错，将缺失或非字符串正文归空。合法字符串与相对顺序保留，其余消息形状和持久格式由宿主校验。依赖缺失时暂停相关分支，独立分支继续。

### 进程控制与宿主权限

进程控制按能力共用安装。同批次更换提供模块时沿用安装，最后一个有效来源撤回后释放监听和本插件持有的方法改写。显式关闭值和冲突声明仍是有效来源。操作只影响对应作用域，后装的其他方法保留。官方 PTC 服务晚到或重挂时重新核验注册作用域与实例身份。

工作台新增进程控制动作时初始值为禁用 PTC Node API。需要其他能力时须显式选择。

`command-confine-passthrough` 使用独立进程控制契约。规则 `executionScope` 缺省为 `agent`。进程贡献只接受支持的无条件动作，每模块贡献一次，即使没有活动 Agent 也初始化、观察保存并撤回。

`ptc-disable-node-api` 同样使用进程控制契约（通道 `host:ptc-disable-node-api`、`executionScope: 'process'`、`value: boolean`），按需通过 `importHostCapability('@deepseek-ai/dsh-ptc-runtime-node')` 观察并核验宿主存活的官方 `NodePtcRuntime` fiber，完整保留其 `executionMode`、`replScoped`、`scriptPersistence`、超时/输出/内存/消息/并发/优雅关闭与 `launch` 配置。多个模块声明一致布尔值时协同生效；同时出现 `true` 与 `false` 冲突、`executionMode: 'per-call'` 下请求 `true`、或官方运行时缺失/不可核验时，记录不可用并保留原运行态。目标值与宿主基线不同且兼容时，在 `officialFiber.ctx.isolate('ptcRuntime')` 隔离作用域实例化受管 `NodePtcRuntime` 并拦截返回，同时保留 `tool-visibility` 工具可见面窄化；目标恢复一致、撤回、冲突或卸载时立即切回原实例并安全 `dispose()` 释放旧受管实例与子进程资源。

沙箱和审批默认、权限预设、文件写入范围及审批决定由宿主管理。宿主按部署配置确定新会话默认权限，用户的显式选择与既有会话记录保留。

在工作台中编辑进程作用域规则，添加宿主控制动作并选择「禁用 PTC Node API」。开启时写入 `value: true`，关闭时写入 `value: false`；删除动作会撤回本模块的贡献。

### 委派深度与等待上限

`host-control / delegation-limits` 的 `value.maxDepth` 为非负安全整数，`value.askTimeout` 为 1–2147483 秒的整数。至少声明一项。深度应用于官方委派工具省略该值时，显式值与由外部 provider 管理的子代理沿原路径处理。等待上限应用于官方提问工具显式传入 `timeout: -1` 时，省略和有限值沿宿主原语义。

插件在普通装配中观察真实官方工具的登记。对应工具缺失或已登记且无法验证所有者时，暂停显式依赖该字段的分支，独立分支继续。下次可验证登记后正常重判。参数随已接受的步骤固定，关闭只作用后续步骤。

## 已接受步骤与说明替换

普通 `assembly.target.sections.replace: [{ name, text }]` 原位替换第一个作者名称相同且正文非空的段，保留 order、complete 等官方元数据。目标缺失或没有非空正文时跳过。计划模式可据此编辑 `plan:policy` 全文，真实开关、日志、审批和退出工具仍归官方 planMode。

`sections.replace` 与 `contexts.replace` 都支持非空字面 `match`，要求名称和原文各自唯一匹配，歧义或原文缺失时透传并告警。`sections.keep/remove` 选择所有原名匹配的段，`sections.append` 命中首个原名匹配的段。`contexts.clear` 与上下文替换互斥。官方 `refreshContext` 调用原 provider 后复用该工具步骤已接受的替换，规则热更新只影响后续步骤。审批和沙箱说明属于运行上下文，计划说明属于系统段。文字说明沿原权限所有者执行。

## 文件读取上限

`host-control` 动作可声明 `capability: file-read-limits`。`value` 至少声明 `maxLineLength`、`maxBytes`、`limit` 中一项，已声明值须为正安全整数；分别表示UTF-16代码单元计数的每行长度、包含行间换行和截断后缀的UTF-8输出字节、默认及最大读取行数。未声明字段及 `readStreamMinSize` 保持原owner配置。

额度沿普通条件、受众、完整候选及数字草稿进入当前 Agent 的工具步骤。同一 Agent 的同字段同值共存，不同字段组合。异值候选拒绝，动态冲突拒绝新步骤，已接受步骤保留快照。插件复用官方读取工具工厂、原 owner 及其有效配置，原官方路径、流式读取、解码、资源校验、结果渲染和观测契约继续生效。

官方工具来源无法验证或依赖缺失时沿用宿主额度，暂停依赖分支。登记恢复后重判，关闭只影响后续步骤。
