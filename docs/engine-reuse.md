# 统一规则引擎复用指南

[规则与模块](adr/0007-unified-condition-action-rules.md)决定行为归属。[宿主增强](adr/0002-insertion-points-remain-independent.md)约定插入点、作用域和方法改写的撤回条件。[编辑目标](adr/0014-module-subject-declared-per-operation.md)与[安装契约](adr/0017-named-rule-files.md)分别约束写入权限和数据来源。

| 要查的问题 | 入口 |
| --- | --- |
| 保存后怎样发布，失败怎样恢复，怎样在别的项目装配引擎？ | [装配、发布与跨项目复用](subsystems/engine-assembly.md) |
| 会话压缩后，带会话去重的规则会再注入吗？ | [历史读取与去重](subsystems/engine-rules.md#历史读取与去重)及同页的晋升重建 |
| 条件何时求值，插入点和同点顺序怎样决定？ | [规则条件与动作边界](subsystems/engine-rules.md#规则条件与动作边界)。官方载荷与求值窗口见[插入点契约](injection-point-contracts.md) |
| 宿主动作由哪个作用域接收，何时生效？ | [宿主控制动作](subsystems/engine-host-controls.md) |
| 工具怎样呈现、收窄和执行？ | [工具呈现与执行](subsystems/engine-tools.md) |
| 检索如何授权，SELF 如何投递和维护？ | [授权检索、宿主压缩与 SELF](subsystems/engine-context.md) |

参数定义与磁盘保存见[参数架构](architecture-params.md)。

## 原章节链接

- <a id="保存热更新与失败恢复"></a> [保存与发布](subsystems/engine-assembly.md#保存热更新与失败恢复)
- <a id="原生运行与工具面"></a> [原生运行与工具面](subsystems/engine-assembly.md#原生运行与工具面)
- <a id="引擎契约加载器视角"></a> [加载器契约](subsystems/engine-assembly.md#引擎契约加载器视角)
