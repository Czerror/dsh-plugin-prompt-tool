---
name: dsh-module
description: 用于编写、导入或审查 DSH Prompt Tool 的模块定义，编辑已安装模块的规则，排查模块未生效，或转换 SillyTavern 与旧模块格式。
---

# DSH 模块

模块按 Agent 作用域提供规则与能力，官方会话预设由宿主管理。先区分创建、编辑、审查、导入和旧格式转换。只读审查只交付发现，修改按已有授权执行。

## 1. 定位目标与契约

确认实际 `DSH_HOME` 和插件安装根。已安装模块在 `$DSH_HOME/.prompt-tool/modules/<id>/`，启用集合在 `.prompt-tool/config.yml`。已安装的规则正文在 `rules/<ruleId>.yml`，共享设置和模块元数据在 `rules/_settings.yml`，模块变量在 `rules/variables.yml`。当前规则和版本用模块工具读取，完整定义从工作台导出。拟安装的 `module.yml` 的 id 应与目标目录名一致。修改完整定义后，从工作台显式导入。

本技能可能被复制到 `$DSH_HOME/skills/dsh-module/`。从已加载插件位置或安装信息定位**插件包根**，不要按技能目录或默认 profile 推算。`templates/`、`modules/` 相对包根；引擎通过包导出查询，见 [契约入口](reference.md#契约入口)。随包技能只补缺失，已有用户副本要在授权范围内比对更新。

按任务读取 [reference.md](reference.md) 对应章节：

| 任务 | 章节 |
|---|---|
| 选择条件、动作、注入位置，诊断未命中 | 条件与事实、动作与执行点、注入层 |
| 模型/PTC/批准参数、委派深度、宿主能力 | 参数与宿主控制 |
| 编辑规则、记录、变量、文件或检索 | 工具与数据所有权、[读写模块数据](reference.md#读写模块数据) |
| 投递记忆或设置辅助任务 | [模块记忆上下文](reference.md#模块记忆上下文)、[辅助模型派遣](reference.md#辅助模型派遣) |
| 人设、模板赋值、关键词激活 | 人设与变量、上下文激活 |
| ST 导入或旧定义转换 | 导入与旧格式 |

## 2. 构造最小候选

新模块从一条关闭的规则起步，确认启用授权后再激活：

```yaml
id: my-module
name: 我的模块
capabilities:
  - use: plugin.rules
rules:
  - id: project-rules
    enabled: false
    then:
      - id: inject
        kind: inject-text
        config:
          layer: pre-step
          strategy: static
          position: after-user
          dedupe: session
          text: 按用户确认的项目约束执行。
```

编辑已有模块时保留未知字段、注释、资产与完整分支树，只改变任务要求的内容：

- 通过工作台或规则工具编辑已安装模块。仅在用户要求更新根定义或导出时，使用“回写 module.yml”或“回写并导出”。整个 `rules/` 缺失时优先恢复唯一有效的交换备份，无备份才从根定义重建。备份无效或有多份时保留现场。单个文件缺失或损坏时就地修复。用外部完整定义覆盖前，先预览再确认导入。
- 共享参数使用工作台的 `layerSettings`，行级配置在交换定义中归 `moduleConfigs`。记录、变量和文件可用 `plugin.module-data` 提供的 `read_data` 和 `write_data` 读写。
- `customTools` 只声明需要的自定义工具。官方工具与普通委派沿用会话预设。
- 普通文件只可追加到 `memory.md` 或 `data/`。账本通过记录操作读写。旧模块须按当前契约手动转换，升级前备份模块目录和宿主存储。用户 AGENTS.md、CLAUDE.md 及独立指令策略走授权通道，正文留在原文件。

`if` 是单键节点。用 `all/any/not/notAny` 组合。动作 id 在整条规则的 then/else/嵌套树内唯一。else 必须对应 if。缺事实为 `UNAVAILABLE`，取反也不放行。规则的 layer 是注入动作缺省层与展示归属，不建立跨层执行顺序。

## 3. 校验并提交

已有规则优先用 `read_rules({ moduleId })` 取得完整树、版本和当前目录。向 `edit_rules` 提交完整规则候选及 `expectedRevisions`，先用 `validateOnly: true` 校验。工具参数以实际 schema 为准。

离线核对规则可用包导出 `dsh-plugin-prompt-tool/engine/rule-spec.mjs` 的 `compileRules(module.rules, { moduleId: module.id })`。它只校验规则数组，不验证完整模块、资产可读性或运行依赖。有模板文件时还需按该函数的 `promptConfigOptions` 提供实际模块根。完整模块走工作台或导入候选校验。

保存时将读取返回的 `revisions` 作为 `expectedRevisions`。关闭已有规则或修改分组、互斥设置时传 `settingsChanged: true`。用 `activateRuleId` 启用互斥规则会停用同组其他规则，跨模块组还会影响其他已启用模块。删除整条规则用 `rule: null`。版本冲突先重读，不重放旧写入。

| 结果 | 后续 |
|---|---|
| 校验拒绝或版本冲突 | 修正候选或重读版本，已提交内容保持 |
| `activationPending` | 用返回版本与 `activateRuleId` 重试选择，不重放 edits |
| 已保存、仅运行发布失败 | 用 `refreshOnly` 重试发布，不混用 edits/activateRuleId/validateOnly |

## 4. 验证生效并交付

手改 `rules/` 中的具名文件后，刷新工作台核对内容，在下一次装配时确认生效。保存只确认写盘，发布后还需核对目标 Agent 的装配状态。外部完整定义按第 2 步预览导入。变量值更新无需重新装配。插件代码、bundle 或 patch 更新需要用户重启 DSH，保留当前运行服务。

按需求观察实际主/子 Agent 的条件命中、投递位置与次数、工具可见/执行面或变量写入。重点复核所改边界：没有事实、未授权目标、过期版本或依赖缺失。静态编译成功只证明声明合法。

仓库开发遵守 AGENTS.md 的检查要求。安装包使用者不依赖未分发的开发脚本。交付列出修改目标、实际运行的检查、未验证项和是否需要更新技能副本/重启。只读审查按上述所有权、执行点、版本与生效边界给出发现和改法。
