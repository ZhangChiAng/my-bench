# 第一阶段验证记录

时间：2026-12-01 UTC。未做评分，仅验证运行通路。全部真实调用串行执行，每个配置一次。

## 环境

- 首先执行 `docker info` 成功：OrbStack，Docker Server 29.8.2，linux/arm64。
- 宿主机默认 Node 22.23.5；验证使用仓库内下载并通过官方 SHA-256 校验的 Node **24.23.0**，没有改全局配置。
- 镜像：`my-bench/base:pi-1.7.0`。
- 实际 image ID：`sha256:3b1880dbd81c3e7ab9cef80d6563adc592e225d850a6d8ce163dc6827de305fc`。
- pi：`@earendil-works/pi-coding-agent@1.7.0`。
- pi-lead 来源：`d182e13d17fe950844e928ff96e5683ad2bd000b`，同步时来源工作区干净。
- 只确认可用 provider 的名称，没有打印任何凭证。选用已有 auth.json 中的 DeepSeek 凭证；auth 通过单文件读写挂载提供给 pi，没有手工编辑。
- `/opt/pi-lead` 扩展加载和 peerDependencies 解析正常，不需要额外安装/搬动副本。

## 命令

```bash
export PATH="$PWD/.tools/node-v24.23.0-darwin-arm64/bin:$PATH"
docker build -t my-bench/base:pi-1.7.0 -f images/base/Dockerfile .
node --test tests/*.test.ts

# 一次只运行一个；不要并发刷新 OAuth
for role in plain scout worker lead; do
	node src/cli.ts run --task _smoke --role "$role" \
		--model deepseek/deepseek-flash --thinking off --no-interactive
done
```

plain 实际执行时省略了 `--no-interactive`，其默认就是单次模式，其余参数一致。

## 真实运行结果

所有行的模型都是 **`deepseek/deepseek-flash`（DeepSeek V4.1 Flash）**，请求和主会话实际 thinking 都为 **off**。

| 角色 | 容器 / CLI 退出码 | 耗时 ms | input | output | cacheRead | cacheWrite | tokens 合计 | cost 合计 USD |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| plain | 0 / 0 | 5048 | 2321 | 377 | 5632 | 0 | 8330 | 0.001182492 |
| scout | 0 / 0 | 3581 | 2351 | 331 | 4224 | 0 | 6906 | 0.001127844 |
| worker | 0 / 0 | 3044 | 2094 | 275 | 3968 | 0 | 6337 | 0.000982008 |
| lead（含子 agent） | 0 / 0 | 15225 | 6838 | 2472 | 14464 | 0 | 23774 | 0.005104584 |

耗时包含镜像检查和 Docker 启动，不是纯模型响应时间。cost 是 pi 目录估算，不是账单。

四次均满足：

- `meta.status = completed`，usage 无警告/失败，stderr 为空。
- 原有 `greeting.txt` / `AGENTS.md` 未变；workspace 出现内容为 `Hello from my-bench. Smoke OK.\n` 的 `smoke-result.txt`。
- `diff.patch` 包含该新增文件；workspace 没有收集器添加的提交/暂存改动。
- 主会话和非交互事件流均已落盘；重新解析会话得到的 usage 与产物一致。
- 四份主会话的 system message 均包含题目 AGENTS.md；声明工具分别为 plain/worker 的 read,bash,edit,write，scout 的 read,grep,find,ls,bash，以及 lead 的 subagent。
- Node 原生回归测试 **18/18 通过**，所有自编 TypeScript 文件通过 `node --check`。

### lead 子 agent 用量

真实调用顺序为 scout → worker；两个子 agent 都返回 completed / exitCode 0，模型为同一个 `deepseek/deepseek-flash`。

| 来源 | input | output | cacheRead | cacheWrite | tokens | cost USD | turns |
|---|---:|---:|---:|---:|---:|---:|---:|
| 主会话 | 2835 | 807 | 4608 | 0 | 8250 | 0.001846548 | 3 |
| scout | 1970 | 1132 | 5120 | 0 | 8222 | 0.001980120 | 3 |
| worker | 2033 | 533 | 4736 | 0 | 7302 | 0.001277916 | 3 |
| 子 agent 合计 | 4003 | 1665 | 9856 | 0 | **15524** | **0.003258036** | 6 |

已从主会话 `details.results[].usage` 统计到子 agent，没有与 `details.results[].messages` 重复累计。

## 产物目录

以下均相对于 `/Users/chaly/Dev/my-bench/`，目录已保留，但被 Git 忽略：

- plain：`runs/2026-12-01T17-00-57-927Z__smoke_plain_deepseek-deepseek-flash_off_597873f4/`
- scout：`runs/2026-12-01T17-01-10-807Z__smoke_scout_deepseek-deepseek-flash_off_efd4cf47/`
- worker：`runs/2026-12-01T17-01-14-574Z__smoke_worker_deepseek-deepseek-flash_off_be55cd9f/`
- lead：`runs/2026-12-01T17-01-17-818Z__smoke_lead_deepseek-deepseek-flash_off_c94819ca/`

## 交互参数检查（未调用模型）

```bash
node src/cli.ts run --task _smoke --role lead \
	--model deepseek/deepseek-flash --thinking off \
	--scout-model deepseek/deepseek-flash --scout-thinking low --worker-thinking high --dry-run

node src/cli.ts run --task _smoke --role plain \
	--model deepseek/deepseek-flash --thinking off --interactive --dry-run
```

检查了最终 argv：有 `docker run -it`、`-ns -np -a`，没有 `-nc`、`-p`、`--mode json`；仅有 workspace/agent/sessions/auth 四个挂载。lead 加载 `-ne -e /opt/pi-lead --lead`。生成的 lead.json 正确覆盖 scout=low、worker=high。

- lead dry-run：`runs/2026-12-01T17-03-50-681Z__smoke_lead_deepseek-deepseek-flash_off_b928b37f/command.json`
- plain dry-run：`runs/2026-12-01T17-03-50-829Z__smoke_plain_deepseek-deepseek-flash_off_ef09822b/command.json`

## 限制及计划适配

- Node 24 本地副本只放 `.tools/`；克隆到其他机器仍需自行提供 Node 24。
- 当前 worker.md 没有 tools，按 pi-lead 原语义省略 `--tools`；没有另造工具白名单。lead 无独立 agent 定义，使用已批准的真实扩展模式。
- diff 使用不挂载的 `baseline.git/` + 临时 index，防止 agent 修改 `.git/config` 后在宿主机触发 hooks/filters，同时不改 workspace 的 index/历史。
- 增加 `--dry-run`、本地并发锁、镜像快照核对、随机运行后缀及 usage 的 overhead，以便检查/复现和避免漏计。
- 上游子 agent 不继承主 CLI 的资源开关，未修改 vendor；有 `.pi/` 项目资源的联合测试需人工检查。scout 的 bash 不是只读沙箱，已在 README 说明。
- 未实际操作交互 TUI，未强制刷新 OAuth，也未构建题源镜像。真实凭证测试使用 DeepSeek；OAuth 和其他 provider 尚未逐一验证。
- 本阶段不提供计费上限、评分或任何质量结论；未落盘的被中止调用不能保证 usage 完整。
