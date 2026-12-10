# 后端参数框架

## 按问题查阅

- [规则、共享参数或排序保存后，怎样确认已写盘、重试发布？](subsystems/params-write.md)
- [变量空串会回退吗？模板读取多域后如何提交？](subsystems/variables.md)
- [人设的空值和继承如何生效？](subsystems/params-editors.md#动态人设规则与继承)
- [哪些指令文件可编辑？过滤策略存在哪？](subsystems/params-editors.md#指令文件与逐文件过滤策略)
- [工具定义怎样编辑、校验和注册？](subsystems/params-editors.md#自定义模型工具)
- [旧模块格式怎样显式转换？](subsystems/params-migration.md#旧格式与显式转换)
- [怎样预览并导入模块私有数据？](subsystems/params-migration.md#模块私有数据预览与导入)
- [账本、知识库授权和 SELF 分别由谁负责？](subsystems/params-module-data.md)

## 原生格式与持久状态

[安装、编辑与恢复](adr/0017-named-rule-files.md)。

## 部署设置与编辑目标

启用模块时，以配置锁内读到的最新启用集合为准完成路径及跨模块互斥校验；若另一提交使候选集合冲突，本次启用拒绝且不改写已有合法集合。停用与重复启用保持幂等，配置中的注释及未知字段保留。

编辑目标见[模块主语策略](subsystems/ui-bridge.md#模块主语策略)。模板按来源模块读取变量。

## 磁盘格式：规则与共享参数各有所有者

规则顶层 layer 是注入动作缺省层及展示归属，不建立跨层总顺序。正文和内容策略属于动作，变量属于持久存储。读取叶子可投影稳定身份；映射写入覆盖 then、else、嵌套分支，保持原始条件、未改参数与注释，不写回编译展开或默认值。
