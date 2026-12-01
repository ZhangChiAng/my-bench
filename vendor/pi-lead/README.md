# pi-lead

[pi](https://pi.dev) 的 Lead 模式。主 agent（"lead"）负责与你对话并制定计划；具体执行工作交给 subagent，它们运行在独立的 `pi` 进程中，拥有各自的上下文窗口。只有提炼后的结果会返回，因此 lead 的上下文保持精简，你可以让 lead 运行在最强的模型上。

- **lead**：处于 lead 模式的主会话。只有 `subagent` 工具，外加一个 `<plan_format>` 提示词段落。
- **scout**：只读侦察（`read, grep, find, ls, bash`）。返回压缩后的发现。
- **worker**：拥有完整工具权限。负责修改代码、运行构建和测试。

## 安装

```bash
pi install git:github.com/ZhangChiAng/pi-lead      # 或：pi install ./pi-lead
```

## 使用

| | |
|---|---|
| `/lead` | 切换 lead 模式 |
| `/lead on`、`/lead off` | 显式开启/关闭 |
| `pi --lead` | 以 lead 模式启动 |

切换立即生效，无需重新加载。开启时会记住当前启用的工具，并只保留 `subagent`；关闭时恢复原有工具。该状态保存在会话中，因此恢复会话和 `/reload` 都会保留它。

## 配置模型

可选的 `~/.pi/agent/lead.json`：

```json
{
  "agents": {
    "scout":  { "model": "provider/model-id", "thinking": "high" },
    "worker": { "model": "provider/model-id", "thinking": "high" }
  }
}
```

- `model` 是 `pi --model` 所接受的 `provider/id` 模式；`thinking` 是 pi 的思考级别（`off` … `max`），实际生效的级别会被限制在该模型支持的范围内。
- 两者对每个 agent 都是可选的。未设置 `model` 的 agent 会继承 lead 会话当前的模型和思考级别；只设置 `thinking` 则仅调整思考级别。
- 每次调用 subagent 时都会重新读取该文件，因此修改无需重新加载即可生效。

lead 自身的模型就是会话所使用的模型（`/model`、`defaultModel`）。

## `subagent` 工具

lead 通过该工具派发任务，支持单个、并行（最多 8 个，同时运行 4 个）和链式三种方式。

基于 pi 的 `examples/extensions/subagent`。
