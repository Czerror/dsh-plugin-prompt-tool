---
name: DSH 提示词工具
description: 随宿主外观切换的点阵画布、浮动工具条与属性栏。
colors:
  primary: "#72aaff"
  then: "#70d5ad"
  else: "#efc467"
  order: "#9ca7b7"
  stage: "#121622"
  panel: "#232324"
  inspector: "#232324"
  node: "#162932"
  list-row: "#1c283a"
  ink: "#e7edf6"
  focus: "#a6c7f6"
typography:
  body:
    fontFamily: "system-ui, sans-serif"
    fontSize: "12px"
    lineHeight: "18px"
  field:
    fontFamily: "system-ui, sans-serif"
    fontSize: "13px"
    lineHeight: "20px"
  rule-title:
    fontFamily: "var(--dsw-font-family, system-ui, sans-serif)"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: "19px"
  node-title:
    fontFamily: "var(--dsw-font-family, system-ui, sans-serif)"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: "20px"
  node-kind:
    fontFamily: "var(--dsw-font-family, system-ui, sans-serif)"
    fontSize: "12px"
    fontWeight: 500
    lineHeight: "18px"
rounded:
  badge: "5px"
  row: "8px"
  sm: "8px"
  panel: "8px"
  md: "12px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "6px"
  md: "8px"
  panel: "12px"
  section: "16px"
components:
  button-primary:
    backgroundColor: "var(--dsw-alias-button-primary-fill)"
    textColor: "var(--dsw-alias-label-primary-foreground)"
    typography: "{typography.body}"
    height: "28px"
    padding: "0 10px"
  button-outline:
    textColor: "var(--dsw-alias-label-primary)"
    typography: "{typography.body}"
    height: "28px"
    padding: "0 10px"
  button-ghost:
    textColor: "var(--dsw-alias-label-primary)"
    typography: "{typography.body}"
    height: "28px"
    padding: "0 10px"
  search-input:
    backgroundColor: "var(--dsw-alias-bg-layer-1)"
    textColor: "var(--dsw-alias-label-primary)"
    typography: "{typography.field}"
    height: "36px"
    padding: "0 34px 0 36px"
  canvas-nav:
    backgroundColor: "#232324"
    rounded: "{rounded.panel}"
    padding: "{spacing.xs}"
  module-state:
    textColor: "#94e1b8"
    rounded: "{rounded.badge}"
    padding: "0 6px"
  action-node:
    backgroundColor: "{colors.node}"
    textColor: "{colors.ink}"
    rounded: "10px"
    padding: "24px 12px 7px"
  rule-row:
    backgroundColor: "transparent"
    rounded: "{rounded.row}"
    typography: "{typography.rule-title}"
  switch:
    rounded: "{rounded.pill}"
    width: "36px"
    height: "20px"
---

# DSH 提示词工具设计系统

## Overview

规则工作台围绕点阵画布展开。浅色画布使用白底，深色画布使用蓝灰底。顶栏横向排列规则身份、模块状态和保存反馈。常规状态保持单行，失败原因和重试操作另占一行。点击规则名可查看完整身份和规则概览，沿条件和分支定位动作。

左侧列表负责查找和切换，右侧属性栏负责检查和编辑。模块卡片用中性底色和细边框标出边界。展开后，说明、规则预览与工具分区显示。规则列表按原顺序为相邻的同模块条目显示组头，层设置另列。动作条件库中，条件与动作有独立分组和计数。规则状态以实心点和空心点区分启停，同时保留文字。

规则名称、启停状态和右侧操作共用整行底色，模块组头保持原色。规则行与左栏筛选沿用宿主设置页的中性选中底色。「启用 / 停用」和「参与 / 全部」各占一行，紧邻搜索框和类型筛选。选中项使用正文色和较重字重，深色主题的滑块与选中行同色，浅色主题使用亮面板色。移动按钮平时透明，悬停或键盘聚焦时叠加宿主的悬停底色。键盘焦点另有描边。

## Colors

工作台继承宿主的 `color-scheme`。宿主指定浅色或深色时，界面采用指定外观。宿主选择跟随系统时，工作台随系统切换。切换外观保留编辑状态和画布视角。

工作台在[规则工作区](src/client/features/prompts/rules.module.css)内使用宿主的深色底和面板色。顶栏、列表、属性和弹窗共用[工作台颜色变量](src/client/app/workspace/PromptWorkspace.module.css)。正文和控件使用宿主主题色。画布按亮度调整点阵和连线，颜色类别、线型与标签保持一致。页首色值为深色画布的设计参考，`list-row` 对应选中行。

| 对象 | 浅色 | 深色 |
| --- | --- | --- |
| 画布 | `#ffffff` | `#0f172a` 占 55%，其余取宿主底色 |
| 条件连线 | `#1f63cf` | `#72aaff` |
| 成立 | `#137751` | `#70d5ad` |
| 否则 | `#925809` | `#efc467` |
| 同点次序 | `#5e6676` | `#9ca7b7` |

| 连线 | 在画布上的含义 | 线型 |
| --- | --- | --- |
| 条件蓝 · `primary` | 条件关系，也用于选中节点的外框 | 实线 |
| 成立绿 · `then` | 条件明确成立时对应的分支 | 实线 |
| 否则琥珀 · `else` | 条件明确不成立时对应的分支 | 长虚线（7 / 5） |
| 同点次序灰 · `order` | 同一执行点内的先后次序 | 短点线（2 / 4） |

**连线图例。** 同一种关系在画布与底栏图例中使用相同的颜色和线型。连线标明动作所属的分支。必要事实未知时，成立和否则两支都可能不执行。横线有空间时，标签优先排在线上方。输入端口为空心，输出端口为实心。条件节点本身用金色菱形，条件关系则用蓝线。[画布与图例](src/client/features/prompts/rule-canvas.module.css) · [分支语义](docs/subsystems/ui-workbench.md#规则字段与节点)

卡片的浅底色和细描边区分条件、分组、动作和指令文件，分别使用金、青、绿、紫。卡片左上角保留类型标记，标题和摘要居中。

### 沿连线浏览

选中卡片后，[节点属性栏](src/client/features/prompts/RuleSteps.tsx)顶部按出向、入向列出直接相连的节点。箭头标明方向，名称与关系优先同行显示，空间不足时换行。分支名称已表明成立或否则时，只显示一次。动作附带 ID，条件保留具体取值。悬停或用键盘聚焦一行，画布突出该线和两端卡片，其他分支淡出。移开指针或焦点后恢复原选择。

点击或按 Enter 跳到相邻节点，属性栏原位更新，下方显示对应编辑字段。节点坐标和缩放保持不变。目标已经可见时视角不变，受遮挡或在视口外时平移画布。按 Esc 关闭属性栏，焦点回到当前卡片。

## Typography

工作台列表使用宿主字体，模块名、规则名和库条目采用常规字重。名称缺失时显示 ID。顶栏身份、模块名、规则名与预览条目保持单行。名称被省略时，悬停或用键盘聚焦可查看完整文字。顶栏提示还显示所属模块、对应 ID 和规则摘要。展开的模块说明按宽度折行。属性正文按词折行。

节点首行显示类型图标和名称，根条件右侧标出「规则入口」。标题可折为两行。条件和动作的摘要只显示标题以外的内容。选中节点后在属性栏查看完整字段。执行点分组用虚线圈出，选中后显示实线。属性栏的「新建」和「规则概要」都用右侧箭头表示展开状态。

### 缩放与阅读

| 底栏显示的缩放比例 | 节点内容 |
| --- | --- |
| 低于 50% | 放大标题和类型标记，收起摘要，便于查看分支走向。 |
| 50% 至低于 75% | 标题下保留一行摘要，用于区分同名条件。 |
| 75% 及以上 | 摘要最多显示两行。 |

低于 75% 时，悬停或用键盘聚焦未选中的节点，可在正常字号的提示里查看标题和摘要。同名动作还显示 ID，执行点分组显示完整标题。切换阅读层级时，卡片边界、端口和连线路径保持原位。

## Layout

| 测量对象 | 宽度 | 可见变化 |
| --- | --- | --- |
| 规则工作区 | ≥ 680px | 模块、规则或诊断列表与画布并排。左栏宽度为工作区宽度的 38%，最小 280px，最大 352px。常态下三组顶栏沿顶边对齐，鼠标环境高 44px，粗指针环境高 54px。 |
| 规则工作区 | < 760px | 顶栏优先显示规则名，模块全名保留在提示和概览中。 |
| 规则工作区 | < 680px | 列表覆盖工作区，打开时隐藏后面的规则详情。收起列表后，规则状态和命令排在面板按钮下方。 |
| 画布视口 | < 46rem | 底栏图例收入可展开的按钮。 |
| 规则工作区 | < 56rem | 动作条件库与节点属性或指令编辑器同时打开时上下排列。 |
| 规则工作区 | < 680px 且 < 43rem | 规则身份与命令分两行排列。 |
| 规则工作区 | < 680px 且 < 30rem | 规则列表贴近左右边缘，顶栏紧凑命令以图标显示。 |
| 规则工作区 | ≥ 64rem | 设置、定义同时显示图标与文字。 |

窄容器初次打开画布时保留可读的局部尺度，作者可以用底栏适配全图。320px 宽属性面板在可用高度足够时让分支和动作留在画布区域；短容器中仍以内部滚动保证属性控件和操作可达。工作台嵌入主区、会话或侧栏时都按各自的容器宽度判断。[面板断点](src/client/features/prompts/rules.module.css) · [图例断点](src/client/features/prompts/rule-canvas.module.css)

### 编辑与诊断

指令文件的名称、长度与路径置于紧凑标题区。逐文件开关、全局路径提示和保存状态与正文相邻。短内容按需展开，长内容使用面板可用高度并在正文区滚动。规则设置在宽度充足时并排显示关联字段。

诊断标题、读取时间与运行按钮共用一行。前置步骤把搜索和结果筛选放在列表上方，每行同时显示规则、动作、来源模块和结果。颜色配合文字标记状态，展开后以字段表显示完整标识和定位入口。

## Elevation & Depth

浮动面板用宿主的中性背景遮住后方连线。执行点分组的背景位于连线下方，组内次序和端口仍清晰可见。选中节点带蓝色描边和柔光，直接相连的节点突出各自类型的颜色。键盘焦点另有外圈描边。

## Motion

选中节点时，类型标记短暂放大再恢复。最多八条直接相连的路径播放一次带光尾的亮点，到达输入端时扩散一圈。预览连接不重播动效。切换节点时立即更新高亮。面板和工具栏用短过渡反馈操作，节点位置与画布缩放直接跟随输入。启用减少动态效果时只显示最终状态。

## Shapes

菱形表示条件，圆形表示分组，方形表示动作。指令卡用折角，关闭时用虚线。

## Components

[画布单选组](src/client/ui/CanvasChoice.module.css)与[分段筛选](src/client/ui/controls.module.css)共用中性选中底色、正文色和字重。开关用滑钮位置和明暗区分启停。键盘焦点另有描边。选项可换行，粗指针环境下每项至少高 44px。强制颜色模式保留原生单选圆点。

[组件预览](.impeccable/design.json)

## Do's and Don'ts

### Do

- 让规则名称、所属模块与保存反馈各有清晰的位置。
- 以工作台容器的实际宽度安排面板，给列表和属性内容各自的滚动空间。
- 保留键盘焦点、节点种类标记和连线图例，减少动态效果时仍突出当前连接。

### Don't

- 避免把分支色当成全局成功、警告或错误色。
- 避免把模块启用、规则启用与保存结果合成一个状态点。
- 避免把桌面三列等比缩进窄侧栏，或把单行名称截断用于属性正文。
