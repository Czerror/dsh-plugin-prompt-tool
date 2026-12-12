# dsh-plugin-prompt-tool

中文 | [English](README.en.md)

通过 [DeepSeek Harness（DSH）](https://deepseek-harness.github.io/deepseek-harness/) 的公开接口修改提示词、工具和会话行为。用规则声明触发条件、执行时机和动作，用模块组织规则与增强能力。主会话和子代理可以使用不同的规则，沿用原有的官方预设。

![模块规则按条件向主会话或子代理注入内容](readme/assets/hero.svg)

## 能做什么

在提示词工具工作台中，你可以：

- 编辑提示词、人设、触发条件、变量和主会话／子代理的模型参数
- 新建、启停、复制和分享模块，编辑自定义工具与工具权限规则
- 导入 SillyTavern 预设、角色卡和世界书，转换为模块
- 在模块中按需配置账本、知识检索与持续记忆；知识库接入与持续记忆需另行授权

## 开始使用

完成下方[安装](#安装)后，从侧栏打开 **提示词工具**：

1. 在画布左上角点击 **模块**，按名称或 ID 搜索。点击卡片名称查看规则，卡片内的滑动开关决定模块是否参与运行。新建、导入和全局运行开关位于同一侧栏，改名、复制、导出等操作在卡片的“更多”中。
2. 在规则列表用 **参与 / 全部** 切换模块范围，用搜索框和下拉框筛选规则。**启用 / 停用** 只操作当前筛选结果。点击行内规则名打开画布，用右侧 ↑、↓ 调整同一插入点与位置内的规则顺序。画布顶栏显示所属模块、规则名和保存状态，**启用规则** 只控制当前规则。主会话与子代理动作可通过同一规则的作用范围和分支表达。
3. 展开模块卡可查看模块能力，从规则预览直接进入画布。关闭单条规则后，检索、异常生成恢复等模块能力仍可独立运行。要一并关闭，请停用模块。左侧库按条件和动作分组，可跨组搜索。点库条目在右栏查看说明、选目标并添加，也可直接拖入合法目标。点击画布节点在同一右栏编辑；分支和条件组列出可直接打开的子节点。
4. 左上角的图标依次为 **模块、规则、动作条件库、隐藏、诊断**。选中规则后列表保持展开，可连续切换规则；点击 **隐藏** 可收起左栏。模块列表可按全部、启用或停用筛选。点击 **运行诊断** 查看当前会话的前置步骤、全部会话的规则统计和上下文激活记录。按模块、规则、动作或结果筛选本次文本动作，展开可见加入批次、随后移除或跳过的原因。点击 **定位动作** 跳到画布，再点诊断图标返回原记录。

会话发现的每份指令文件（如 `AGENTS.md`、`CLAUDE.md`）各占一张画布卡。点击文件卡查看路径、保存状态和正文。**启用** 控制这份文件的后续投递，**路径提示** 对所有指令文件生效。离开编辑器会尝试保存更改。磁盘版本冲突时保留草稿，确认重读后才替换草稿。没有模块规则时也能使用文件卡。

导入支持 [YAML](https://yaml.org/)／[JSON](https://www.json.org/json-en.html) 模块文件、目录／[ZIP 压缩包](https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT)，以及 SillyTavern 预设、[PNG 图像](https://www.w3.org/TR/png/)／JSON 角色卡和世界书。新建和导入的模块默认不启用；SillyTavern 功能的转换范围见 [导入说明](docs/SillyTavern.md)。

右栏可编辑节点属性、指令文件和模块层设置，也可直接选择并编辑自定义工具。添加注入模板时，可在搜索对话框中选择模板和目标模块。轻点画布空白收起当前浮层，拖动画布保留选中节点。模块已保存但发布失败时，切换入口后仍可从模块侧栏重试发布。

窄屏初次显示可读的局部视角，底栏可适配全图。选中节点时，直接相连的线会沿方向短暂高亮。系统开启减少动态效果时使用静态高亮。

三个工作台入口共享浏览位置和规则草稿，不再分成主会话与子代理布局。模板插入保留模板自身受众，已有独立规则不会自动合并。收到保存确认后再刷新浏览器。终端界面可通过 `/prompt-tool` 操作模块，`/settings` 中的 **提示词工具** 提供模块运行总开关。

## 安装

当前源码最低支持 DSH `0.3.0-rc.1`。使用 DSH `0.3.0-alpha.1` 的部署可保留插件 `6.5.0`。使用 DSH `0.2.3-alpha.4` 的部署可保留插件 `6.4.0`，使用 `0.2.2-rc.2` 的部署请保留插件 `6.3.1`。CLI 需要 Node.js `^24.22.3 || >=26.13.1` 和 PATH 中可用的 pnpm。自行维护预设或 overlay 的部署，请将 `tool-executor-native`、`tool-executor-ptc` 行及其 `@deepseek-ai/dsh-*` 包名分别改为 `tool-registry-native`、`tool-registry-ptc`。插件自带的装配随包更新。[完整要求](package.json) · [升级说明](CHANGELOG.md)

从启用早期入口的部署升级时，请先从启动器的预加载参数中移除 `dsh-plugin-prompt-tool/early`，再按正常流程启动 DSH。插件管理器继续装配普通入口。被退役字段会在保存校验或规则诊断中指出规则与字段，按[宿主控制动作](docs/subsystems/engine-host-controls.md)核对适用行为。

### 桌面端或 Web

通过宿主的插件管理页安装到当前使用的配置环境（profile）：

1. 打开侧栏的 **插件**，选择 **添加插件**。
2. 输入 `dsh-plugin-prompt-tool`，点击 **安装**，按提示完成检查与安装。
3. 安装完成后选择 **立即启用**；若宿主提示需要重启，重启对应的 DSH 应用或服务。

### CLI

以下命令安装到 `web` profile，然后启动 Web 界面：

```sh
dsh plugin --profile web add dsh-plugin-prompt-tool
dsh --profile web
```

已有其他 CLI profile 时，把两处 `web` 换为它的名称。若该 profile 正在运行，安装后重启它。桌面端使用上面的插件管理页。更多安装方式见 [官方插件指南](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.zh.md)。

## 数据与升级

首次安装会在模块目录保留完整的 `module.yml`，同时生成 `rules/`。每个 `<规则 ID>.yml` 保存一条规则正文，`variables.yml` 保存模块变量值。`_settings.yml` 的 `module` 段保存名称、模块版本、能力和参数，`rules` 映射保存规则的顺序、启停和互斥。[具名规则 YAML](docs/subsystems/ui-workbench.md#具名规则-yaml)

配装优先读取 `rules/`。仅当整个目录不存在时，插件才从同一模块的 `module.yml` 重建切片。已有目录里缺少文件或 YAML 损坏时会报告错误，方便就地修复。升级前只有切片的模块，在插件启动时会从当前有效切片补出根文件。日常编辑写入切片，备份最新配置请使用工作台导出。

已安装模块保存在 `$DSH_HOME/.prompt-tool/modules/<id>/`。在模块“更多”中选 **回写 module.yml**，把当前切片合成根定义。在导出对话框选 **回写并导出**，还会下载同一份 YAML 或包含已有可分享文件的 ZIP。导出不检查附件依赖或规则行为。分享排除私有 `memory.md`、`data/` 和全局变量。停用模块会撤回运行贡献并保留文件。[升级与降级](docs/asset-transfer.md#升级与降级)

升级插件后，重启对应的 DSH 应用或服务以加载新代码。升级不会覆盖已有模块定义或私有数据；需要新版内置模块配置时，请显式更新用户副本。旧版内容模块也不会自动移除，升级后请检查已启用的模块。

旧模块格式的转换与数据迁移见 [旧格式转换](docs/subsystems/params-migration.md#旧格式与显式转换) 和 [资产交换](docs/asset-transfer.md)。

## 进一步配置

按需查阅对应文档：

| 任务 | 文档 |
| --- | --- |
| 编写模块、查看 YAML 示例 | [模块编写指南](skills/dsh-module/SKILL.md) · [字段参考](module.yml) |
| 配置变量、人设与指令策略 | [变量与模板](docs/subsystems/variables.md) · [人设与指令策略](docs/subsystems/params-editors.md) |
| 配置注入位置、工具与高级动作 | [引擎指南](docs/engine-reuse.md) · [插入点契约](docs/injection-point-contracts.md) |
| 导入角色卡、世界书或分享模块 | [SillyTavern 转换](docs/SillyTavern.md) · [资产交换](docs/asset-transfer.md) |

## 内置模块

内置模块可按需启停或替换：

- **Ponytail**：注入精简务实的工程规则，提供 lite／full／ultra 三档；来源 [ponytail](https://github.com/DietrichGebert/ponytail)。
- **Caveman**：保留技术事实，精简回答表达，提供普通／极简／文言三档；改编自 [caveman](https://github.com/JuliusBrussee/caveman)。
- **PTC 模式**沿用预设或第三方提供的 `run_code` 与 SDK，缺少入口时为当前 Agent 补挂官方 PTC 根。
- **技能面收窄**：通过 `skill_search`／`skill_load` 按需查找和加载。新安装的模块仅排除 `skill-catalog` 消息。已有模块可在“过滤注入消息”中选择“仅排除”，添加 `skill-catalog` 并保存。切换到排除模式前请记下原有名单。
- **Soul**：提供判据、结构化账本、授权检索与动态 SELF 等持续身份能力；改编自 [dsh-agent-soul](https://github.com/cyanwell/dsh-agent-soul)。
- **工具面收窄** 默认保留核心工具、提问和子代理协作工具，其余通过 `tool_search` 按需解锁。

## 本地开发

要复现发布检查，在干净的 Windows 工作区使用与 [GitHub Actions](.github/actions/setup/action.yml) 相同的 Node.js 版本和 [package.json](package.json) 中 `packageManager` 指定的 pnpm，运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm run verify:ci
git diff --check
```

`verify:ci` 依次执行类型检查、lint、含构建的完整测试、宿主契约和打包安装验证。提交到 `dev` 或 `main` 的 PR 会在 Windows runner 上执行同一入口；发布标签在 npm 发布前再验证一次。

构建后可在 DSH 插件管理页用 `link:` 加仓库绝对路径安装本地版本；更新代码后重启宿主。

## 项目状态

最新正式版本见 [GitHub Releases](https://github.com/Czerror/dsh-plugin-prompt-tool/releases/latest)。

## 许可与来源

本项目采用 [MIT 许可](LICENSE)。部分能力参考或移植自 [dsh-anchored-standard](https://github.com/xiaobright/dsh-anchored-standard)、[dsh-router-standard](https://github.com/yjh051108/dsh-router-standard) 和 [dsh-super-injector](https://github.com/yjh051108/dsh-super-injector)；版权与许可见 [第三方许可](engine/THIRD_PARTY_LICENSES)。
