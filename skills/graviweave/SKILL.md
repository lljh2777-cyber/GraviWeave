---
name: graviweave
description: 在用户要求用本机 Codex 执行开发任务、查找任务、查询结果、续做或停止时使用。通过 GraviWeave 的四个 MCP 工具操作。
---

# GraviWeave

Antigravity 中的 MCP 服务器名是 `graviweave_codex`。优先使用直接注册的 `mcp_graviweave_codex_codex_run`、`mcp_graviweave_codex_codex_result`、`mcp_graviweave_codex_codex_list`、`mcp_graviweave_codex_codex_stop`。如果工具按需加载，使用内置的 `call_mcp_tool`，将 `ServerName` 设为 `graviweave_codex`，`ToolName` 设为下文对应的短工具名，并传入 `Arguments`。工具参数以 Antigravity 提供的 MCP 工具定义为准。

1. 用户要 Codex 动手时，用 `codex_run` 派工。用户明确指定的执行目录要直接填入 `cwd`，即使它是 Antigravity 当前项目的子目录。用户未指定执行目录时，使用当前项目的绝对目录。派工指令首句写明本次的具体目标，续做时也写清本次要做的事。随后简述范围、必要检查和结束条件，只带相关文件和约束。用户的方案或改动范围已经明确时，把目标文件路径和约束交给 Codex 自行读取，不要先把大段无关源码预读进当前对话。修改完成且必要检查通过后返回结果，无新问题就结束检查。首次派工时从 `runtime` 和 `cwd` 告诉用户实际 Codex 路径、项目目录和模型。`model` 为 `null` 时说明沿用本机默认模型。
   新建和续做都逐项处理本轮的 `model`、`reasoning_effort` 和 `speed`。优先填用户指定的值，明确要求“沿用默认”的项留空。用户说“按任务自行选择”时可为授权的项代选；普通派工省略三个参数，续做也省略上一轮的选择。Standard 填 `standard`，Fast 填 `fast`。例如“用 Standard、推理 medium、模型默认”只填 `speed` 和 `reasoning_effort`。可用 `requested_settings` 核对本轮请求的档位。遇到模型或档位不支持时，将具体错误告诉用户。
2. 在当前对话为每项任务记下 `task_id`、`thread_id`、`project`、`branch`、`worktree` 和实际 `cwd`。不同 worktree 可以直接各派一项。收到 `blocked: true` 时，返回的任务 ID 是占用该目录的任务。**严禁在同一回合内连续循环调用 `codex_result` 死等**；单回合内最多调用 1 次 `codex_result`，未完成时必须按下面规则休眠或交还：
   - **中长任务（多文件修改、完整测试或 `high`/`xhigh` 推理）且需自动跟进**：派工后不立刻连查 `codex_result`，直接调用 `schedule` 设一次性定时器（常规任务 2–3 分钟，`high`/`xhigh` 3–5 分钟）并结束当前回合休眠；唤醒后再查 1 次 `codex_result(wait_seconds: 0)`，未完成则继续定时。
   - **短任务（预计 1 分钟内完成）**：派工后最多查 1 次 `codex_result(wait_seconds: 20)`，若仍未完成则改用 `schedule` 或交还用户，禁止再循环调用。
   - **无需自动跟进时**：派工拿到 `task_id` 后直接结束回合，提醒用户在 GraviWeave 任务控制台查看实时进度（本地刷新，不消耗对话额度）。
   - 若 `unknown` 任务仍占用目录，先让用户确认指定旧任务已退出。只有确认后才在下一次 `codex_run` 提供该任务的 `confirm_exited_task_id`。其他 worktree 可继续派工。
3. 当前对话缺少任务 ID 或用户想找回其他对话里的任务时，用 `codex_list` 查当前实例保留的记录。知道执行目录时传 `cwd`。Git 查询会列出同项目各 worktree。用 `prompt_preview` 向用户展示每项任务的目标，结合 `worktree`、`cwd` 和 `task_id` 定位。旧记录可能没有预览。要看正在运行、停止或待确认退出的任务时，传 `active_only: true`，省略 `limit` 可查全。文件变更、命令退出码和 Codex 总结用 `codex_result` 读取。
4. 完成后用四项说明结果。**做了什么**用一句话概括，并注明是 Codex 总结。**改了哪里**列出 `changed_files` 中可取得的文件。**检查了什么**从 `commands` 里找实际的验证命令并报告退出结果，`exit_code: 0` 表示进程成功退出，`null` 表示退出结果未核实。各项都保留来源，事件未记录的修改或检查若由 Codex 提及，则标为 Codex 自述。**还差什么**列出未完成或待确认事项。失败时直接说明错误原因。当 Codex 已完成且 `commands` 中必要检查均为 `exit_code: 0` 时，依据事件记录、Codex 总结和（需要核对范围时的）`git diff --stat` 汇报即可；除非用户要求深入复核或检查缺失/失败，否则不要全文回读大文件或重复重跑已通过的测试。
5. 用户要续做时，用指定任务的 `thread_id` 调用 `codex_run` 校验并启动。沿用原 `cwd`，或用同一 worktree 中的目录指定目标。用户换任务时省略 `thread_id`。停止时按 `task_id` 调用 `codex_stop`，并用 `codex_result` 确认终态。用户只说“停一下”且目标不明时，先用 `codex_list` 查待处理任务。有多个可能目标时，先问要停哪一项。对尚未确认退出的 `unknown`，沿用旧任务确认流程。`stopping` 表示仍在等待指定任务退出。已写入的修改保留。
