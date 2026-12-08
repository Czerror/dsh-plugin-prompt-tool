# 工作台直接读写具名规则文件

2026-12-09 采纳。此决定修订了 ADR-0016 的规则存储与冷启动恢复约定。[首次安装切片](https://github.com/Czerror/dsh-plugin-prompt-tool/issues/60#issuecomment-7527102027) · [冷启动决策](https://github.com/Czerror/dsh-plugin-prompt-tool/issues/60#issuecomment-7525007161)

作者需要按规则 ID 找到已安装模块的正文，能在编辑器里直接改，也能在工作台看到同一内容。`rules/<id>.yml`、`rules/_settings.yml`、`rules/variables.yml` 共同拥有已安装模块的规则和模块变量。工作台改一条正文时写回对应文件。首次安装时，模块名称、作者填写的版本、能力及参数写入 `_settings.yml` 的 `module` 段。导出从三类具名文件直接重组完整定义。工作台回执的版本按当时的文件内容计算。[整模块回执决定](https://github.com/Czerror/dsh-plugin-prompt-tool/issues/60#issuecomment-7526277896)

规则的语义校验沿用实际配装入口。在途步骤使用已接受的快照。冷启动时无效文件使该模块跳过配装并报告原因；作者仍可根据工作台和日志的信息修正原文件。日常请求沿用内存快照。单人顺序编辑无需目录监听、外部编辑仲裁或单独应用动作。
