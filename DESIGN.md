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

工作台与宿主主题一致。规则作者应能辨认当前模块、规则、节点和保存状态。模块参与、规则启停与运行命中分别展示。

## Colors

控件使用宿主中性色。条件、成立和否则分支用颜色、形状及文字共同区分。强制颜色模式保留选中标记和焦点轮廓。

## Typography

沿用宿主字体。长名称可换行或在悬停和键盘聚焦时查看全文。

## Layout

根据所在容器分配列表、画布和属性区的空间。窄栏保留可读字号及键盘可达的编辑和返回操作。错误信息紧邻输入。

## Motion

选中节点时只突出直接连接。减少动态效果时用静态标记保留相同信息。

## Components

优先使用[共享控件](src/client/ui/)与[工作台主题变量](src/client/app/workspace/PromptWorkspace.module.css)。[设计工具预览](.impeccable/design.json)
