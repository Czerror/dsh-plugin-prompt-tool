# Issue tracker: GitHub

本仓库的 Issue 和规格由 GitHub Issues 跟踪。普通 Issue 的分类和状态按 `triage-labels.md` 选择标签。[本仓库的 Issues](https://github.com/Czerror/dsh-plugin-prompt-tool/issues)

**PRs as a request surface: no.**

## 当技能要求“发布到 issue tracker”

每次会话首次建票前，在本仓库运行 `gh repo view --json nameWithOwner --jq .nameWithOwner`，核对目标为 `Czerror/dsh-plugin-prompt-tool`。用 `gh issue create --title "标题" --body-file "正文.md"` 建票，保存返回的 Issue URL 供规格和票据引用。

## 当技能要求“获取相关 ticket”

下列命令中的 `$ticket`、`$map`、`$blocker` 分别代表任务票、地图和阻塞票的 Issue 编号，执行时填入实际值。

- **读取** 用 `gh issue view "$ticket" --json number,title,body,state,labels,comments` 读取票据和讨论。只有编号且类型不明时，先查 `gh api "repos/{owner}/{repo}/issues/$ticket" --jq 'has("pull_request")'`。返回 `true` 表示该编号是 PR。
- **查找** 用 `gh issue list --state open --label ready-for-agent --json number,title,labels` 列出待代理实施的票据。按需替换状态、标签或用 `--limit` 调整条数。
- **分诊** 按[标签映射](triage-labels.md)选择分类和状态。已有分类的票从待评估转为待代理实施时，用 `gh issue edit "$ticket" --remove-label needs-triage --add-label ready-for-agent` 替换状态。
- **关闭** 先用 `gh issue comment "$ticket" --body-file "结论.md"` 留下结论，再用 `gh issue close "$ticket"` 关闭。已关闭的票需要补充结论时，直接追加评论。

## 决策变更的角色回复

修改 Issue、Spec 或 Map 的已有决策时，只在对应的 GitHub Issue 下追加角色回复。再次变更时另发一条回复，保留原正文和历次评论。

三个角色名由用户指定，分别为架构师、评审者、工程师。每条评论的首行只写实际发言的角色名，用 Markdown 加粗。空一行后，用自然语言写清原决定、新决定和变更原因。

```markdown
**架构师**

原定{原决定}，现改为{新决定}，因为{原因}。
```

在 Deck 中把整条回复放入 `deck_issue_patch` 的 `comment` 字段。使用 GitHub CLI 时，运行 `gh issue comment <编号> --body-file <评论文件>`。

## Wayfinding operations（Wayfinding 操作）

### 建立地图、子票和依赖

- **Map** 用 `gh issue create --label wayfinder:map --title "地图标题" --body-file "地图.md"` 建图，正文按 Wayfinder 模板记录 `Destination`、`Notes`、`Decisions so far`、`Not yet specified` 和 `Out of scope`。[查看本仓库的地图 Issue](https://github.com/Czerror/dsh-plugin-prompt-tool/issues?q=is%3Aissue%20label%3A%22wayfinder%3Amap%22)
- **子票** 用 `gh issue create --parent "$map" --label wayfinder:task --title "子票标题" --body-file "子票.md"` 创建。按类型选用 `wayfinder:research`、`wayfinder:prototype`、`wayfinder:grilling` 或 `wayfinder:task`。关联已有票用 `gh issue edit "$map" --add-sub-issue "$ticket"`。
- **依赖** 若子票必须等另一张票完成，用 `gh issue edit "$ticket" --add-blocked-by "$blocker"`。建子票时已知依赖，也可给创建命令加 `--blocked-by "$blocker"`。

若本机 `gh issue` 缺少上述关联选项，用 `gh api` 写入同一原生关系。URL 中使用 Issue 编号，请求体中的 `sub_issue_id` 和 `issue_id` 使用目标票的数据库 ID。以下两组命令按需要分别执行。

```bash
# 把已有子票挂到地图
ticket_id=$(gh api "repos/{owner}/{repo}/issues/$ticket" --jq .id) &&
  gh api --method POST "repos/{owner}/{repo}/issues/$map/sub_issues" -F sub_issue_id="$ticket_id"

# 记录子票被哪张票阻塞
blocker_id=$(gh api "repos/{owner}/{repo}/issues/$blocker" --jq .id) &&
  gh api --method POST "repos/{owner}/{repo}/issues/$ticket/dependencies/blocked_by" -F issue_id="$blocker_id"
```

### 查找、认领和完成下一张票

**Frontier** 是地图中第一张仍打开、无人认领且未关闭阻塞项为零的子票。在仓库内运行以下查询。全部页面读取成功后，取输出的第一行。

```bash
gh api --paginate "repos/{owner}/{repo}/issues/$map/sub_issues" \
  --jq '.[] | select(.state == "open" and (.assignees | length) == 0)
    | select((.issue_dependencies_summary.blocked_by // error("缺少阻塞计数")) == 0)
    | "#\(.number) \(.title)"'
```

查询成功且无输出表示当前没有符合条件的原生子票。单查一张票的未关闭阻塞数用 `gh api "repos/{owner}/{repo}/issues/$ticket" --jq .issue_dependencies_summary.blocked_by`。`total_blocked_by` 包含已关闭的阻塞票。请求失败或计数缺失时，先查明原因再认领。

仅当仓库不支持相应原生关系时，才用正文记录该关系。缺少子票功能时，在地图正文按顺序列任务清单，子票正文顶部写 `Part of #地图编号`。缺少依赖功能时，在子票正文顶部写 `Blocked by: #编号, #编号`。有正文关系时，按地图顺序逐票核对状态、负责人和每张阻塞票的状态，再选第一张可开工的票。

- **Claim** 用 `gh issue edit "$ticket" --add-assignee @me` 认领选中的票。
- **Resolve** 先在子票评论中写下答案，涉及决策变更时使用[角色回复](#决策变更的角色回复)。关闭子票后，到地图正文的 `Decisions-so-far` 追加一句摘要和这条评论的链接。

## 查阅历史 Markdown 票据

以下是原有 `.scratch/` 票据的格式。按明确路径读取完整文件，默认检索可能跳过该目录。

### 约定

- 规格文件为 `.scratch/<feature-slug>/spec.md`
- 任务与子任务存放于 `.scratch/<feature-slug>/issues/<NN>-<slug>.md`，一票一文件，编号在该目录内从 `01` 开始递增
- 普通 Issue 的 triage 状态记录在文件顶部附近的 `Status:` 行，取值见 `triage-labels.md`；同处用 `Category:` 行记录 `bug` / `enhancement`（category 与 state 各恰好一个）；历史 Wayfinding 子任务使用 `claimed` 和 `resolved`
- 评论和讨论追加到文件底部的 `## Comments` 标题下

### 状态行必须是机器可读的

deck 只认拉丁字段名 `Status`（两侧的 `**` 当装饰剥掉，冒号全角半角都行），冒号后是状态词：

- 完成词 `resolved` / `completed` / `closed` / `done`，以及 `wontfix` → 票显示为已关闭；
- 其余值、或没有状态行 → 票一直显示为打开；
- 地图子票只有 `claimed` / `resolved` 两档。

中文写法 `**状态**：已完成` 不被识别——deck 从没打开过的票就是这么卡在 open 的。

### 票文件模板

实施票（`.scratch/<feature>/issues/<NN>-<slug>.md`）：

    # NN · 标题

    Status: ready-for-agent
    Category: enhancement

    ## 验收
    ...

完成时把状态行改成 `Status: resolved`。

容器（`spec.md` / `map.md`）读可见的 `Status:` 行优先，没有才读隐藏注释：

    <!-- DSH-STATUS: closed -->

取值 `open` / `ready-for-agent` / `closed`。

宿主提供 `deck_issue_patch` 时优先用它更新状态（关闭用 `close: true`）；未提供时用内置编辑工具更新上述状态行，完成后回读确认。
