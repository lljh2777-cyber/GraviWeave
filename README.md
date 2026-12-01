# GraviWeave

在 Antigravity 对话中派工给本机 Codex，查询结果、续做或停止。

## 本地安装

准备 Node.js 22 或以上、已登录的本机 Codex 和支持插件的 Antigravity App。默认从 `PATH` 查找 `node`、`git` 和本机 Codex。Windows 使用 `codex.exe`。找不到 Git 时，工具会提示并按普通目录执行。

在插件目录运行以下命令，然后在 Antigravity 启用 GraviWeave：

```powershell
npm install --omit=optional
npm run build
agy plugin install .
```

也可以手动安装到 `~/.gemini/config/plugins/graviweave/`。复制 `plugin.json`、`mcp_config.json`、`package.json`、`README.md`、`skills/`、`dist/` 和 `node_modules/`，然后重新打开 Antigravity。

需要指定 Codex 或模型时，在 `mcp_config.json` 的 `mcpServers.codex.env` 下设置 `GRAVIWEAVE_CODEX_PATH`（可执行文件绝对路径）或 `GRAVIWEAVE_MODEL`（模型名）。缺省模型由本机 Codex 选择。任务以 `workspace-write` 和非交互审批模式执行，沿用本机的 Codex 登录。

## 使用

在 Antigravity 对话中输入 `/graviweave`，然后说“让 Codex 修复当前项目的 CSV 导出乱码。运行相关测试，必要检查通过后就结束。”完成后可以说“继续，给文件名加上日期”，或在执行中说“停一下”。

用 Git 手动创建 worktree，派工时分别指定目录。同一个 MCP 实例可以同时运行不同 worktree 的任务，每个 worktree 一次执行一项。普通目录或 worktree 的执行范围重叠时，后一个任务会收到占用它的任务 ID。暂存、提交和合并仍由用户执行。

每次执行用 `task_id` 查询或停止。续做用 `thread_id`，执行目录沿用会话原 `cwd`。Git 会话须匹配原项目、worktree 和分支。detached HEAD 须仍指向原提交。历史会话按原 `cwd` 校验，并提示缺少原分支记录。

用 `codex_list` 查当前 MCP 实例可见的任务，包括其他对话留下的记录。传入 Git 目录会查询同项目各个 worktree，并列出路径与所查 worktree 重叠的旧记录。传入普通目录会按重叠范围查询。省略 `cwd` 可查询该实例的所有项目。

列表中的 `prompt_preview` 来自本次派工指令，续做时取本次续做的要求。任务记录只保存这段单行预览，连续空白合并为空格，最多 80 个字符（含省略号）。升级前的任务没有此字段，仍可按目录和任务 ID 找回。

待处理任务排在最前，已结束任务按结束顺序排列。列表默认返回 10 条，`limit` 可以指定 1 到 50 条。开启 `active_only` 并省略 `limit` 时返回全部待处理任务。`total` 是截断前的匹配数。开始和结束时间采用 UTC，旧记录及人工确认退出的旧任务可能缺少时间戳。用 `codex_result` 查看完整结果。

停止会保留已写入的修改。结果区分 Codex 总结和执行事件。文件列表来自 Codex 的文件变更事件，通过 PowerShell 写入的文件可能只出现在命令记录和 Codex 总结里。

MCP 重启后，遗留的活动任务会显示 `unknown`，并继续占用自己的执行范围。确认指定旧任务已退出后，在该目录的下一次 `codex_run` 中传入它的 `confirm_exited_task_id`。服务会保存这次确认，其他工作目录可以继续使用。

任务记录位于 Antigravity 分配的 `${PLUGIN_DATA}/tasks.json`。同一 Git 项目的各个 worktree 共用最近结束的 20 条记录。普通目录按规范化后的 `cwd` 各自保留 20 条。正在运行、正在停止和未确认退出的 `unknown` 另外保留。旧记录缺少结束顺序时，沿用原保存顺序。缺少 Git 项目标识的旧记录按原 `cwd` 计入。

超过上限的任务无法再查询。某个会话的最后一条有效记录被裁剪后，GraviWeave 无法续接该会话。Codex 自己保存的会话和项目文件仍可从本机查看。

## 验收

Windows 上的 Antigravity App 试用中，同一项目的 `alpha` 和 `beta` 两个 worktree 同时处于 `running`。`alpha` 写入标记后被停止，终态为 `cancelled`，标记保留。`beta` 独立完成并读回了自己的文件。

本地 MCP 用真实 Git worktree 和可控的 Codex 事件覆盖目录占用、双分支续接、分支及 detached HEAD 变化、普通目录和重启恢复。

`npm test` 构建插件并运行任务列表、时间戳、取消、历史保留、续接和空仓库回归测试。测试使用项目 `.agent-trash` 中的独立目录。
