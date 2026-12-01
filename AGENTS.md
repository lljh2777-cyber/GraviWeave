# GraviWeave 项目约定

每次完成修改并通过相关测试后，用户已授权直接完成以下步骤。

1. 提交本次改动，并将当前分支推送到对应的远端分支。
2. 将与该提交对应的插件产物同步到本机 Antigravity 全局安装目录 `%USERPROFILE%\.gemini\config\plugins\graviweave`，保留本机配置覆盖项和 `${PLUGIN_DATA}` 中的项目与任务记录。
3. 核对远端提交和全局安装产物。运行文件有变化时，等活动任务结束后重载 GraviWeave 的 MCP 服务，并确认面板可以打开。
