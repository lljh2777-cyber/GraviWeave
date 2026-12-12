# GraviWeave

GraviWeave 是一个 Antigravity 插件。可以从对话或任务控制台把开发任务派给本机 Codex，在多个项目和 Git worktree 之间查看进度、核对结果、续做或停止任务。两个入口使用同一个本地 stdio MCP 服务时，共享任务和目录占用。

## 项目说明

- **协作分工**：Antigravity（Gemini）负责理解需求、拆解任务和汇总结果；本机 Codex 负责改代码和跑检查；插件负责异步转交、目录防冲突和轻量任务记录。
- **权限与数据**：沿用本机 Codex 登录，任务以 `workspace-write` 沙箱和非交互审批模式执行，不引入额外云服务或遥测。Git 暂存、提交和合并由用户手动完成。
- **对话派工使用以下四个 MCP 工具。**

| 工具 | 用途 |
| --- | --- |
| `codex_run` | 在指定绝对目录异步派工，可为本轮指定模型、推理强度和速度。传入 `thread_id` 时继续原会话。目录被占用时返回 `blocked: true` 与占用任务 ID |
| `codex_result` | 按 `task_id` 查询状态和结果（支持最多等待 20 秒）；终态返回文件变更、命令退出码和 Codex 总结 |
| `codex_list` | 列出当前 MCP 实例保留的任务摘要（含 `prompt_preview` 与时间戳），支持按项目目录过滤或只看待处理任务 |
| `codex_stop` | 请求停止指定任务；需用 `codex_result` 确认实际终态，已写入的修改保留 |

## 安装

### 前置环境

- Node.js 22 或以上
- 已完成本机登录的 Codex（Windows 使用 `codex.exe`）
- 支持插件的 Antigravity App
- 建议安装 Git（默认从 `PATH` 查找 `node`、`git` 和 Codex；找不到 Git 时会提示并按普通目录执行）

### 方式一：复制提示词让 AI 帮你安装

把下面这段提示词直接发给 Antigravity 或其他本地编码助手：

```markdown
请帮我在本机安装 Antigravity 插件 GraviWeave（仓库：https://github.com/lljh2777-cyber/GraviWeave.git）。按以下步骤执行：

1. 检查环境：确认 `node -v` >= 22、`git --version`，以及 `PATH` 中可找到本机 Codex（Windows 为 `codex.exe`，其他平台为 `codex`）。如有缺失或未满足要求，直接告诉我具体缺什么并停下来。
2. 确认安装源码存放目录（如我未指定，先问我放在哪里，或征得同意后克隆到合适目录），执行 `git clone https://github.com/lljh2777-cyber/GraviWeave.git`。
3. 进入插件目录，运行：
   - `npm install --omit=optional`
   - `npm run build`
4. 安装插件到 Antigravity：
   - 如果本机有 `agy` 命令，在插件目录运行 `agy plugin install .`。
   - 如果没有 `agy` 命令，手动将 `plugin.json`、`mcp_config.json`、`package.json`、`README.md`、`skills/`、`dist/` 和 `node_modules/` 复制到 `~/.gemini/config/plugins/graviweave/`。
5. 如果需要指定 Codex 绝对路径或固定模型，先询问我，再按需在 `mcp_config.json` 的 `mcpServers.codex.env` 下配置 `GRAVIWEAVE_CODEX_PATH` 或 `GRAVIWEAVE_MODEL`。
6. 安装完成后，汇报实际安装路径、Node 与 Codex 检查结果，并提醒我在 Antigravity 中启用 GraviWeave（手动安装需重启 Antigravity）。
```

### 方式二：手动安装

克隆仓库后，在插件目录运行以下命令，然后在 Antigravity 中启用 GraviWeave：

```powershell
git clone https://github.com/lljh2777-cyber/GraviWeave.git
Set-Location .\GraviWeave
npm install --omit=optional
npm run build
agy plugin install .
```

也可以手动安装到 `~/.gemini/config/plugins/graviweave/`：复制 `plugin.json`、`mcp_config.json`、`package.json`、`README.md`、`skills/`、`dist/` 和 `node_modules/`，然后重新打开 Antigravity。

需要指定 Codex 或模型时，在 `mcp_config.json` 的 `mcpServers.codex.env` 下设置 `GRAVIWEAVE_CODEX_PATH`（可执行文件绝对路径）或 `GRAVIWEAVE_MODEL`（模型名）。未设置模型时沿用本机 Codex 默认选择。

从 0.4.1 或更早版本升级时，等活动任务结束并关闭使用同一数据目录的旧服务，再加载新版。手动安装需同时同步 `dist/` 和为宿主平台安装的运行依赖，包含 `fs-native-extensions` 的原生模块。

## 使用

### 从任务控制台操作

在 Antigravity App 2.34.0 及以上版本，从左栏 **Plugins → GraviWeave** 打开全局页，或从对话侧栏 **＋ → Plugins → GraviWeave** 打开同一套界面。手动打开侧栏时，宿主没有提供当前对话的项目目录。请先按名称和路径选择项目，再点击「新任务」或「工作目录」选择派工位置。刷新保留本面板的选择。全局页仍默认显示列表中的首个项目。

- 选择项目后查看各工作树的分支、未提交文件数和占用。Git 项目按公共 Git 目录归组，普通目录按绝对路径区分。旧任务缺少工作树记录时，面板按原目录当前所属的 Git 项目归组，原始任务记录保留。可以手动登记目录，移除登记后有任务历史的项目仍可找到。
- 在「工作目录」点击「新建工作树」，选择起始本地分支，填写新分支名和单层目录名。核对短提交号和目标路径后点击「创建」。工作树位于主仓库同级的 `<主仓库名>-worktrees` 目录内，内容来自所选提交。起始分支有新提交时，点击「刷新起点」重新核对。创建成功后可直接在新目录派工。
- 在空闲工作树点击「派工」，或在任务详情中续做。展开「本轮设置」可指定模型、推理强度和请求速度。留空的项使用目标目录当前的默认值，续做时也会重新取默认值。
- 有任务运行或正在停止时，可见面板每 2.5 秒查询一次聚合状态。运行中显示当前命令、已结束命令数和 Codex 事件记录的文件数。浏览和刷新只查询本地服务，派工与续做使用本机 Codex。
- 任务详情分别展示完整派工指令、Codex 的总结、命令与退出码、文件事件，以及查看时工作树的 Git 改动。长总结默认显示前 8 行，点击「展开总结」可查看全文。Git 清单也可能含有用户或其他任务的修改。在对话侧栏可点击仍然存在的文件，用宿主原生视图打开。旧版本已截短的历史结果仅能显示保存下来的内容。
- 在「命令与退出码」中展开「失败输出」，可查看 Codex 捕获的标准输出与错误输出。每条失败命令最多保留末尾 4 KiB，每次任务共保留最近 32 KiB。输出片段仅在任务详情中展示，查询结果和对话引用只列命令及退出码。
- 在「当前 Git 未提交改动」中点击「差异」，查看文件相对当前 HEAD 的净变化，含暂存和未暂存的修改。未跟踪的文本文件可点击「预览」。每次按需读取一个文件，最多展示 64 KiB。
- 在支持文本上下文的对话侧栏，点击「引用到当前对话」可将任务摘要附到当前对话。查看其他任务不会改变引用，再次点击引用会替换上一次的内容。由你决定何时发送下一条消息。
- 服务重启后，遗留活动任务会显示「待核对」。点击「核对占用」，核实对应的旧 Codex 执行已经退出后再确认。确认随任务记录落盘，其他重叠任务会继续占用目录。
- 每个 `${PLUGIN_DATA}` 由一个 MCP 进程独占写入。若另一个服务启动时报告数据目录正在使用，可继续使用已运行的实例。服务退出后系统会释放锁，目录里的 `writer.lock` 会供下次启动复用。

### 从对话派工

在 Antigravity 对话中输入 `/graviweave`，然后说“让 Codex 修复当前项目的 CSV 导出乱码。运行相关测试，必要检查通过后就结束。”完成后可以说“继续，给文件名加上日期”，或在执行中说“停一下”。

例如，“让 Codex 检查 README，用 Standard，推理强度用 medium，模型沿用默认”。Gemini 会在 `codex_run` 里填入 `speed: "standard"` 和 `reasoning_effort: "medium"`，省略 `model`。说“模型、强度和速度按任务自行选择”可让 Gemini 代选。普通派工省略这三个可选参数。

每次派工或续做都按目标目录当前生效的 Codex 默认值解析省略项。模型优先使用本轮指定值，其次使用插件配置的 `GRAVIWEAVE_MODEL`。可指定的速度为 `fast` 和 `standard`。Standard 可以覆盖本机 Fast。按次选择需要 Codex CLI 0.151.0 或更高版本。任务详情和 `codex_result.requested_settings` 可核对本轮请求；服务端实际采用的处理档位以提供方为准。

- **多 worktree 并行**：使用任务控制台或 Git 创建 worktree，派工时分别指定目录。同一个 MCP 实例可同时运行不同 worktree 的任务，每个 worktree 一次执行一项。普通目录或 worktree 的执行范围重叠时，后一个任务会收到占用它的任务 ID。
- **等待长任务省额度**：需要数分钟或 `high`/`xhigh` 推理的任务，避免在对话里连续做 20 秒循环轮询；可让 Antigravity 用 `schedule` 定时器（如 3–5 分钟）休眠后再查，或直接在 GraviWeave 面板查看实时进度（本地刷新，不消耗对话额度）。
- **查询与续做**：每次执行用 `task_id` 查询或停止。续做用 `thread_id`，执行目录沿用会话原 `cwd`。Git 会话须匹配原项目、worktree 和分支；detached HEAD 须仍指向原提交；历史会话按原 `cwd` 校验并提示缺少原分支记录。
- **任务列表**：用 `codex_list` 查当前 MCP 实例可见的任务（包括其他对话留下的记录）。传入 Git 目录会查询同项目各个 worktree，并列出路径与所查 worktree 重叠的旧记录；传入普通目录按重叠范围查询；省略 `cwd` 查询该实例的全部项目。
  - `prompt_preview` 来自本次派工或续做的指令，单行合并空白后最多 80 字符（含省略号）。
  - 待处理任务排在最前，已结束任务按结束顺序倒序排列。默认返回 10 条，`limit` 可设 `1–50`；开启 `active_only` 且省略 `limit` 时返回全部待处理任务；`total` 为截断前的匹配数。时间戳为 UTC。
- **停止与结果来源**：停止会保留已写入的修改。结果区分 Codex 总结与执行事件；文件列表来自 Codex 的文件变更事件，通过 PowerShell 写入的文件可能只出现在命令记录和 Codex 总结里。
- **重启恢复**：MCP 重启后，遗留的活动任务会显示 `unknown` 并继续占用原执行范围。确认指定旧任务已退出后，在该目录的下一次 `codex_run` 中传入其 `confirm_exited_task_id` 解除占用；其他不重叠目录不受影响。
- **记录保留**：任务记录保存在 Antigravity 分配的 `${PLUGIN_DATA}/tasks.json`。同一 Git 项目的各 worktree 共用最近结束的 20 条记录；普通目录按规范化后的 `cwd` 各自保留 20 条；`running`、`stopping` 和未确认退出的 `unknown` 另外保留。超过上限的记录无法再查询或经由 GraviWeave 续接，但 Codex 本机保存的会话和项目文件仍可本地查看。
  - 单条任务详情的 UTF-8 JSON 超过 64 KiB 时，完整派工指令、总结、完整错误、命令和文件事件保存在同级的 `task-results/` 目录。备份任务历史时，请一起复制 `tasks.json` 和 `task-results/`（如有）。旧记录可直接读取，下次保存时也会按大小分开存放。

## 配合 GraviWeave 初始化业务项目

### 给人看的简要说明

#### 核心原则
1. **先简单建库，需要并行再加 worktree**：新项目先按习惯建一个常规 Git 仓库并做一次初始提交，确认有两项以上并行工作时再建 worktree。
2. **worktree 必须放在主仓库外面**：GraviWeave 按目录是否重叠判断占用，不能放进主仓库的 `.worktrees\`，否则主仓库与内部 worktree 会互相阻塞。
3. **每个 worktree 自包含**：Codex 在 `workspace-write` 沙箱内运行，构建产物、缓存和临时目录（如 `.agent-trash/`）保持在各自工作目录内，不要写向 `../` 外部路径。

#### 推荐摆放（以 `ReportTool` 为例）

```text
E:\Projects\
├─ ReportTool\                  # 主仓库，Antigravity 默认打开这里
│  ├─ AGENTS.md                 # 项目规则、最小检查命令、结束条件（随初始提交入库）
│  ├─ .gitignore                # 忽略构建产物、.agent-trash/ 等
│  └─ ...                       # 源码、测试与文档
└─ ReportTool-worktrees\        # 需要并行时再建，与主仓库平级
   ├─ fix-csv\                  # 分支 fix/csv-encoding
   └─ export-date\              # 分支 feat/export-date
```

#### 第一天要做的事
- 完成 `git init` 后，写一份简短的 `AGENTS.md` 并随初始提交入库，写明：运行环境、实际构建/测试命令、改动某类功能需要跑的最小检查、做到哪里结束，以及**提交和合并由人手动完成**。之后拉出的所有 worktree 都会自动继承这份约定。
- 业务仓库里无需另建任务台账，任务 ID、会话 ID 和派工预览由 GraviWeave 维护。

#### 日常并行操作
1. **按需拉分支目录**（PowerShell，在主仓库已有初始提交后）：
   ```powershell
   Set-Location 'E:\Projects\ReportTool'
   git worktree add -b fix/csv-encoding '..\ReportTool-worktrees\fix-csv' main
   git worktree add -b feat/export-date '..\ReportTool-worktrees\export-date' main
   ```
2. **派工指具体目录，查询指主仓库**：派工时把 `cwd` 指向具体 worktree（如 `E:\Projects\ReportTool-worktrees\fix-csv`），同一分支的后续修改直接复用原 worktree；要找回多条分支上的任务时，对主仓库调用 `codex_list` 即可。
3. **避免冲突**：并行任务尽量错开不同模块；Codex 写入期间不在 Antigravity 中修改同一批文件；暂存、提交和合并由人手动完成。

### 给 AI 看的初始化与协作提示词

可直接用于项目初始化指令、Antigravity 规则，或按需精简后写入业务项目的 `AGENTS.md`：

```markdown
本项目配合 GraviWeave（Antigravity + 本机 Codex）开发，初始化和日常协作遵守以下约定：

1. 目录与 Git 布局
- 新项目先初始化为常规 Git 仓库并建立初始提交；不提前创建空 worktree。
- 需要并行开发时，在主仓库同级创建 `<项目名>-worktrees\<任务目录>` 存放 Git worktree，禁止把 worktree 建在主仓库内部（避免目录重叠导致 GraviWeave 阻塞）。
- 构建产物、缓存和临时目录（如 `.agent-trash/`）必须留在当前工作目录内部并加入 `.gitignore`，不要向工作目录外的相对路径写入文件。

2. 项目内约定（AGENTS.md）
- 仓库根目录维护一份简短的 `AGENTS.md` 并随 Git 提交，内容限定为：运行环境、构建与最小测试命令、按改动范围对应的必要检查、完成标准，以及“暂存、提交、合并和清理 worktree 由用户手动完成”。
- 不在业务仓库中另建任务台账文件；任务状态、会话 ID 与派工预览统一通过 GraviWeave 管理。

3. 派工与查询规则
- 派工时 `cwd` 必须指向具体工作目录（主仓库或某个 worktree 根目录），不传外层收纳目录。
- 同一分支的后续修改优先复用原 worktree 和原 `thread_id`；并行派工时尽量拆分到不同模块以减少合并冲突。
- 查询全项目所有分支的任务时，对主仓库目录调用 `codex_list`。
- Codex 正在某个工作目录写入期间，不要同时修改该目录下的文件。
```

## 验收

Windows Antigravity App 2.36.0 的一次宿主实测中，全局页和两个不同项目的对话侧栏返回相同的 MCP 进程号和实例标识，主题随宿主切换。另一次运行从侧栏派出任务，全局页看到任务并请求停止，侧栏随后显示「已停止」和空闲工作树。点击详情中的未提交文件成功打开了宿主文件页签。

在同一安装版的全局页上，`alpha` 的新任务和 `beta` 的续做任务同时显示为运行中，随后各自完成。`beta` 的 Codex 会话 ID 与原任务一致。两条验收任务均只生成文字，结束后两个工作树恢复空闲。

Windows 上的 Antigravity App 试用中，同一项目的 `alpha` 和 `beta` 两个 worktree 同时处于 `running`。`alpha` 写入标记后被停止，终态为 `cancelled`，标记保留。`beta` 独立完成并读回了自己的文件。

本地 MCP 用真实 Git worktree 和可控的 Codex 事件覆盖目录占用、双分支续接、分支及 detached HEAD 变化、普通目录和重启恢复。

`npm test` 构建插件并运行任务列表、时间戳、取消、历史保留、续接和空仓库回归测试。测试使用项目 `.agent-trash` 中的独立目录。
