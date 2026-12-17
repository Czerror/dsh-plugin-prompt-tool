# Soul 资产来源与适配

来源：[cyanwell/dsh-agent-soul](https://github.com/cyanwell/dsh-agent-soul)。2026-12-17 核对时，上游默认分支 `v4main` 与 [v4.3.0](https://github.com/cyanwell/dsh-agent-soul/tree/v4.3.0) 均指向 `d7d35c6f`，采用 [MIT 许可](https://github.com/cyanwell/dsh-agent-soul/blob/v4.3.0/LICENSE)。

旧版正文最后同步于 `cd58d6d`。上游转为独立软件后，本插件对照 `482fb3fd` 和移除前的作者稿 `57c487da`，将原文镜像改为适配说明。新版参考上游的 [SELF 骨架](https://github.com/cyanwell/dsh-agent-soul/blob/v4.3.0/seed/SELF.src.md)、[检索与原文核对](https://github.com/cyanwell/dsh-agent-soul/blob/v4.3.0/docs/ECHO-ARCHITECTURE.md)及[事实时效与证据冲突](https://github.com/cyanwell/dsh-agent-soul/blob/v4.3.0/docs/v4/echo-v43-unified-math-and-mingjian-rfc.md)。

[精简 ECHO 说明](ECHO-权威口径.md) 保留内部分层、来源回取和自检原则。整体功能分层见 [layers.md](../layers.md)，实际操作见 [tools.md](../tools.md) 与 [ledger.md](../ledger.md)。

本插件使用自身模块规则与宿主工具，不分发上游独立运行时、kit、CLI 或安装流程，也不要求安装 mnemon。具体工具、授权、账本与预算语义以当前模块实现为准。资产更新不授权改写已有用户副本、账本、SELF 骨架或外部知识库。
