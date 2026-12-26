# my-bench

私有 SWE benchmark 的第一阶段运行环境。被测对象是**不同模型 × thinking 在同一版本 pi 上的表现**，不是不同 agent 产品。每次在独立 Docker 容器中跑一个任务，保存最终回答、会话、代码 diff 和 usage，供评审。使用和开发流程见 [AGENTS.md](AGENTS.md)。

目前不做出题、脱敏、自动审计/评分、报告工具、题源仓库镜像、盲评、预算限制或重复采样。`_smoke` 只验证环境通路，不是正式评测题。

## 快速开始

需要 Docker、宿主机 Git、**Node 22**（建议最新 22.x）。TypeScript 使用 Node 原生 type stripping；没有 npm 依赖、无需安装或构建。代码中保留 `.ts` import 后缀。

```bash
cd ~/Dev/my-bench
node --version                 # 应为 v22.x
docker info
docker build -t my-bench/base:pi-1.10.0 -f images/base/Dockerfile .
node --test tests/*.test.ts

node src/cli.ts run --task _smoke --role plain \
	--model deepseek/deepseek-flash --thinking off
```

直接使用宿主机 Node 22（本机为 22.23.5），无需下载仓库内的 Node 分发包或调整 PATH。

## 目录

```text
src/                 CLI、准备/启动容器、角色映射、usage/diff 收集
config/pi/           仓库固定的容器 pi 默认配置和请求扩展
scripts/             手动同步 pi-lead 的脚本
vendor/pi-lead/      从指定 commit 的工作区白名单复制的固定副本
images/base/         基础镜像 Dockerfile；上下文是仓库根目录
tasks/<id>/          prompt.md + task.json，小型题目可附带 repo/
suites/<name>.json   每份清单指定模型和要测的推理档位
.cache/sources/      按仓库和提交缓存的 Git 题源，不进 Git
runs/rounds/<id>/    本轮的计划、模型快照、运行及外层评审记录，不进 Git
runs/<run-id>/       每次运行的评测记录和按题目配置保留的工作区，不进 Git
tests/               无网络、无模型调用的 Node 原生测试
```

逐文件说明见 [FILES.md](FILES.md)，真实冒烟结果见 [SMOKE.md](SMOKE.md)，派生镜像说明见 [images/README.md](images/README.md)。

## 添加题目

```text
tasks/my-task/
├── prompt.md        首条用户消息，交互和单次模式都会发送
└── task.json        题源、镜像和工作区保留设置
```

任务 ID 必须是单个目录名。每题都要有非空的 `prompt.md` 和 `task.json`。`image` 可省略，默认 `my-bench/base:pi-1.10.0`。

| 初始工作区 | `task.json` 的写法 | 示例 |
|---|---|---|
| 取自独立 GitHub 仓库 | `repo` 填写仓库、提交和子目录，格式见下文 | [01，Airflow 日志溯源](tasks/01/task.json) |
| 空仓库 | `{ "repo": null }`，无需创建空目录 | — |
| 随题目附带小型代码 | `{}`，省略 `repo` 字段时从题目旁的 `repo/` 复制 | [环境冒烟](tasks/_smoke/task.json) |

### 使用独立题源

01 使用[为评测修改过的 Airflow](https://github.com/ZhangChiAng/my-bench-airflow)。以下配置让模型只看到该提交的 `repo/` 里的文件。仓库根目录的说明、原仓库的 Git 历史和远端地址都留在工作区之外。

```json
{
  "repo": {
    "url": "https://github.com/ZhangChiAng/my-bench-airflow.git",
    "commit": "d086537afaf4365535b643655ee9dbeeb6fef86f",
    "path": "repo"
  },
  "cleanup": "if-unchanged"
}
```

直接运行评测即可，首次使用时宿主机 Git 自动下载指定版本。私有仓库需要宿主机 Git 已配置 HTTPS 凭证，或通过 GitHub CLI（`gh auth login`）保存了有访问权限的账号。下载过程不提示输入密码。地址须为 `https://github.com/<owner>/<repo>.git`，不能包含账号或令牌。

题源缓存、宿主机 Git 和 gh 的凭证文件都不挂载给模型。下载过程排除 `GH_TOKEN`、`GITHUB_TOKEN` 和 `COPILOT_GITHUB_TOKEN`。这三个环境变量仍按原有模型服务白名单透传给容器，请避免用它们设置题源仓库的访问令牌。

同一 URL 和提交共用一份本地缓存，命中后准备源码无需联网。下载失败、缓存损坏或指定版本不存在时会停止运行。若提示缓存损坏，可在没有运行时移走报错指出的缓存目录，下次会重新下载。

要更新题源，在题源仓库修改并推送代码，用 `git rev-parse HEAD` 获取完整的 40 位提交号。只更新需要切换版本的题目的 `repo.commit`，保留旧提交供历史评测使用。`repo.path` 填写仓库内的相对子目录。运行器核对工作区初始提交的 Git 树与指定子目录一致。已提交的文件即使匹配 `.gitignore` 或 `export-ignore` 也会保留。暂不支持 Git 子模块。

所有模式都在宿主机以固定身份 `my-bench <bench@localhost>` 创建独立的初始提交。题源中的 `AGENTS.md` 会交给 pi 读取。复制本地题目时排除任何层级的 `.git`。工作区拒绝特殊文件、绝对符号链接和指向目录外的链接。

### 评测结束后保留什么

`cleanup` 默认是 `"keep"`，保留全部现场。对于 01 这类以查证为主的题，可以设置 `"if-unchanged"`。模型仍可写文件，运行器会在收集完会话、用量和改动后决定是否精简。

只有运行成功、收集完整、`diff.patch` 为空且工作区前后指纹相同时，才移除本次的 `workspace/` 和 `baseline.git/`。检查范围包括被 Git 忽略的文件、空目录、权限、链接目标和 `.git`。如果工具刷新了 Git 索引，即使源码没变也可能保留完整现场。模型报错、运行中断、有改动或无法完成检查时都会保留现场。具体结果和原因见 `meta.json` 的 `cleanup`。

两种设置都会保留题目、运行配置、会话、用量和 diff。精简只影响新运行结束后的磁盘占用，运行时仍需为完整工作区和 Git 副本留出空间。

## 按清单评测

可以直接告诉外层 Agent “用 cheap 清单跑题目 01，逐档尝试，答对即停”。外层 Agent 按 [AGENTS.md](AGENTS.md) 启动一轮，逐项运行、阅读回答并记录评审。运行器不会自行判断答案正误。

### 维护清单

编辑 [cheap](suites/cheap.json) 或 [flagship](suites/flagship.json)，也可以新增 `suites/<name>.json`。这两份清单仅作示例，模型和档位由你决定。清单只指定主模型和档位，可混用 OFOX 和其他 provider。

```json
{
  "models": [
    { "model": "ofox.ai/deepseek/deepseek-v4.1-flash", "thinking": ["off", "low", "high"] },
    { "model": "openai-codex/gpt-6-astra", "thinking": ["high", "xhigh"] }
  ]
}
```

文件名使用英文字母、数字、下划线及非首位连字符。使用完整模型 ID，同一清单内每个模型只出现一次，档位数组非空且不得重复。模型按文件顺序执行，同一模型的档位按 pi 的顺序从低到高排列。不同清单可为同一模型选择不同档位。新增模型不会自动参评。

### 启动、执行和恢复

```bash
node src/cli.ts suite list --json
node src/cli.ts suite show cheap --json
node src/cli.ts suite start cheap --task 01 --role plain --stop-on-correct --json
```

`start` 只做准备，不调用推理服务。每轮绑定一道题和一个角色。常用 `plain`、`scout` 或 `worker`。`lead` 仍需交互终端，子模型跟随当前项。若需要指定不同子模型，用单独的 `run`。清单校验会逐项报告缺失的模型、本地认证或不支持的档位，失败时不发布新计划。

保存 `start` 返回的 `roundId`，用 `cases[].index` 逐项执行。以下示例中 `$roundId` 和 `$runId` 分别来自启动和单次执行的 JSON。

```bash
node src/cli.ts suite run "$roundId" 1 --dry-run --json
node src/cli.ts suite run "$roundId" 1 --json
# 阅读本次 answer.md 并查证后，将结论和依据传入下面的命令
node src/cli.ts suite review "$roundId" "$runId" --verdict "$verdict" --reason "$reason" --json
node src/cli.ts suite status "$roundId" --json
```

预演不计入进度。正式运行一次只执行一项，沿用仓库运行锁和原有的结果格式，`result.json` 与 `meta.json` 新增 `round` 记录轮次 ID、清单名、序号和模型配置摘要。评审结论取 `correct`、`incorrect` 或 `uncertain`，需要附简短依据。每次成功的运行只能评审一次。`review` 和 `status` 返回的 `attempts` 保留每次执行及评审，`cases` 展示各项当前状态。

| 状态 | 操作 |
|---|---|
| `pending` | 可以执行 |
| `failed` | 查看错误并排查，可按原序号重试 |
| `awaiting-review` | 执行完成，先核对实际模型、档位、回答和证据 |
| `reviewed` | 已有外层评审结论，查 `attempts[].review` |
| `blocked` | 答对即停模式下，等待同模型较低档的运行或评审 |
| `skipped` | 同模型较低档已答对，当前项未测 |

默认保留全部档位。只有指定 `--stop-on-correct`，并且运行完成、`answer.status` 为 `ok`、实际主模型与档位均匹配、外层评审为 `correct`，才跳过同模型更高档。状态中的 `verified` 只核对运行信息和回答提取结果。未测、运行失败、答案错误应分开记录。

### OFOX 同步与快照

- 含 `ofox.ai/` 的轮次由宿主机在 `suite start` 时自动获取一次[公开模型目录](https://ofox.ai/zh/docs/api/openai/models)和协议列表。仅选用未弃用、支持文本生成且上下文和输出上限有效的型号。保留完整 ID，根据协议匹配 Gemini、Anthropic Messages、OpenAI Responses 或 Chat Completions。映射参考固定镜像中的 pi 模型能力，最终用同一镜像查询 `thinkingLevels`。
- 目录请求固定访问 `https://api.ofox.io`，不传认证。推理使用 pi 已保存的 `ofox.ai` 认证，或由宿主机提供 `OFOX_API_KEY`。配置中仅保存环境变量引用。运行器与宿主机 pi 的 OFOX 插件各自独立，不读取宿主机的 `models.json`。同步失败时停止，重试 `start` 即可。只含其他 provider 的轮次无需连接 OFOX。
- `runs/rounds/<roundId>/` 保留 `plan.json`、合并仓库默认配置后的 `models.json` 以及 `progress.json`。每项运行校验计划和模型文件摘要，按固定镜像 ID 启动，将模型配置复制到本次 `agent/`。`PI_OFFLINE=1` 禁用 pi 的启动目录更新，显式推理仍需联网。清单和评审记录留在容器外。题目、角色定义、pi 版本、扩展或本轮已执行过的题源树发生变化时，应重新开一轮。
- 单独的 `run` 若主模型或子模型显式使用 OFOX，会为这次运行同步一次，即使 `--dry-run` 也需要网络和 Docker。使用已有轮次的 `suite run --dry-run` 可复用快照，无需重新同步。

## 查询模型和推理档位

```bash
# 列出 pi 根据本地认证配置判断可用的模型
node src/cli.ts models list
node src/cli.ts models list --provider deepseek --json

# 包括没有配置认证的模型
node src/cli.ts models list --all --json

# 按完整 ID 在全部模型中查找
node src/cli.ts models show deepseek/deepseek-flash --json

# 加 --with-ofox 临时获取公开目录，不改变已有轮次
node src/cli.ts models list --with-ofox --provider ofox.ai --all --json
node src/cli.ts models show ofox.ai/deepseek/deepseek-v4.1-flash --with-ofox --json
```

查询使用本地基础镜像，先校验 pi 版本和 pi-lead 快照标识。默认离线，指定 `--with-ofox` 时由宿主机联网获取公开目录。独立查询容器禁用网络，只读挂载仓库或临时生成的模型配置和可选的 `~/.pi/agent/auth.json`，按白名单透传已设置的环境变量。查询不创建评测工作区，不调用模型，也不刷新 OAuth。

两条命令的 JSON 均含 `schemaVersion`、`piVersion`、`imageId` 和 `models` 数组。每个模型包含完整 `model`、`available`、`reasoning`、按 pi 顺序排列的 `thinkingLevels`、`contextWindow` 和 `maxTokens`。`list` 无匹配时返回空数组，`show` 找不到精确 ID 时以非零状态退出。

按 `thinkingLevels` 选择推理档位。它来自镜像中 pi 的 `getSupportedThinkingLevels`，适用于本地目录和仓库的模型配置。`available` 仅表示 pi 在本地识别到可用配置，服务端权限、余额和在线目录可能不同。评测时仍需核对实际档位。

## 运行命令

```bash
node src/cli.ts run --task <id> --role <role> \
	--model <provider/id> --thinking <level> \
	[--dry-run] [--interactive] [--json] \
	[--scout-model <provider/id>] [--worker-model <provider/id>] \
	[--scout-thinking <level>] [--worker-thinking <level>]
```

thinking：`off | minimal | low | medium | high | xhigh | max`。pi 会根据模型能力调整实际级别；命令的请求值记录在 meta，实际值在原始会话及 `usage.actualModels`。请使用完整且准确的模型 ID，避免 pi 的模糊匹配影响比较。

`lead` 固定使用交互 TUI；`plain` 默认使用单次 JSON，可加 `--interactive` 进入交互 TUI；`scout`、`worker` 固定使用单次 JSON，不能使用 `--interactive`。交互模式需要真实终端；不支持 `--no-interactive`。

| 角色 | 提示词/工具来源 | 模式 |
|---|---|---|
| `plain` | 普通 pi，无追加角色提示词和工具限制；仅加载下述 Fast 请求扩展 | 默认单次 JSON；`--interactive` 切换为交互 TUI |
| `scout` | 副本 `agents/scout.md` 正文和 frontmatter tools | 固定单次 JSON |
| `worker` | 副本 `agents/worker.md`；当前没有 tools 字段，保留 pi 默认工具 | 固定单次 JSON |
| `lead` | 显式加载 `/opt/pi-lead --lead`；由副本提供 lead 提示词和真实 subagent 工具 | 固定交互 TUI |

所有顶层角色带 `-ns -np -a --model ... --thinking ... --session-dir /sessions` 和 `-ne`，**不带 `-nc`**。统一显式加载 `-e /agent/extensions/openai-codex-fast.ts`，仅调整 Codex 的服务档位，不追加提示词、工具或修改 thinking；其他自动发现的扩展仍禁用。lead 另带 `-e /opt/pi-lead --lead`。standalone 角色的追加提示词去掉 frontmatter 后写入 `agent/role-prompt.md`。

角色不是固定枚举：`agents/*.md` 按 frontmatter 的 name 自动注册为独立角色；默认模式定义在 `src/roles.ts` 的数据表中。当前解析器覆盖副本使用的简单 frontmatter，以及 tools 的 CSV、内联列表、缩进列表；不是通用 YAML 解析器，不支持的 tools 格式会明确报错。没有 tools 或空 tools 与上游一样表示 pi 默认工具。

当前副本没有 `agents/lead.md`，因此 `lead` 是真实 pi-lead 联合测试，不凭空编造独立 lead 提示词。若以后需要独立 lead 基线，可以在源包增加一个不同 name 的 agent 定义，再手动同步。

```bash
# 独立侦察 / 实现
node src/cli.ts run --task _smoke --role scout --model deepseek/deepseek-flash --thinking low
node src/cli.ts run --task _smoke --role worker --model deepseek/deepseek-flash --thinking off

# plain 可选交互 TUI；需要真实终端
node src/cli.ts run --task _smoke --role plain --model deepseek/deepseek-flash --thinking off --interactive

# lead 固定打开交互 TUI；需要真实终端
node src/cli.ts run --task _smoke --role lead --model deepseek/deepseek-flash --thinking high

# 联合测试，子 agent 默认继承此次 lead 的模型/thinking，可分别覆盖
node src/cli.ts run --task _smoke --role lead \
	--model deepseek/deepseek-flash --thinking high \
	--scout-model deepseek/deepseek-flash --scout-thinking off \
	--worker-model deepseek/deepseek-flash --worker-thinking low

# 只准备 workspace/config，打印最终 Docker 命令，不启动容器、不调用模型
node src/cli.ts run --task _smoke --role lead --model deepseek/deepseek-flash --thinking off --dry-run
```

`--dry-run` 可选，正式评测前无需预演。它仍会按需下载题源，创建 runs 目录并保留可检查的工作区和配置，跳过 `baseline.git/` 副本和运行后的精简。meta 状态为 `dry-run`，不要求终端。

`lead` 和带 `--interactive` 的 `plain` 使用 `docker run -it`，stdin/stdout/stderr 直接交给终端，退出 pi 后才收集产物。默认 `plain`、`scout`、`worker` 使用 `-p --mode json`，原样将 stdout 写入 `events.jsonl`、stderr 写入 `stderr.log`。交互会话保存在 `sessions/`，不额外录制终端屏幕。

启动失败、模型错误或中断时尽量保留并收集已有产物。`meta.exitCode` 保留真实 Docker/pi 退出码；未启动则为 null。若 pi 返回 0 但会话显示模型/子 agent 失败或收集不完整，CLI 仍返回 1，见 meta.errors。这不是质量评分；产物正确与否完全由人判断。

### 供外层 Agent 调用

```bash
node src/cli.ts run --task 01 --role plain \
    --model deepseek/deepseek-flash --thinking low --json
```

每次完成准备的运行（含预演和执行失败）在结束时写入 `result.json`。加 `--json` 后，stdout 只输出同一份 JSON 对象，进度写入 stderr。交互模式此时要求 stdin 和 stderr 连接终端，TUI 输出也走 stderr。预演的 Docker 命令见 `command.json`。参数错误、运行锁冲突或准备失败等没有完整摘要的情形返回非零退出码，JSON 含 `status: "failed"`、`runId: null` 和 `errors`。

| 摘要字段 | 使用方法 |
|---|---|
| `schemaVersion`、`runId`、`runDir` | 当前格式版本为 1。用绝对目录 `runDir` 和 `artifacts` 中的相对路径定位文件 |
| `status`、`exitCode`、`signal`、`errors` | 区分 `dry-run`、`completed` 和 `failed`。`exitCode` 是容器退出码，收集出错时即使容器返回 0，CLI 仍返回非零 |
| `task`、`role`、`interactive`、`model`、`requestedThinking` | 请求的题目、角色、交互模式、模型和推理档位 |
| `actualModels`、`actualModel`、`actualThinking` | 前者列出 `usage.actualModels` 的主会话配置键。只有一种配置时提取模型和档位，未知字段为 `null`。混合配置或无记录时两个单值均为 `null` |
| `piVersion`、`imageId`、`baselineTree` | 核对环境与初始源码，题源提交及子 Agent 配置见 `meta.json` |
| `durationMs`、`usage` | 耗时、各类 Token、轮数和 `estimatedCostUsd`。预演时两者为 `null`，详细用量见 `usage.json` |
| `answer`、`artifacts`、`cleanup` | 回答提取状态、文件路径和工作区精简结果 |

**先检查运行状态，再检查回答。** `completed` 仅表示运行及原有产物收集流程成功。`answer.status` 为 `ok` 时，`artifacts.answer` 指向 `answer.md`，`answer.session` 是相对 `sessions/` 的文件名，`line` 从 1 开始，`entryId` 在缺失时为 `null`。运行器只提取主会话最后一条正常结束的助手消息中的文本，排除推理块、进度更新、工具调用和子 Agent 消息。

遇到未完成的回答、截断或缺少文本时标记 `missing`，多会话或分支不明时标记 `ambiguous`，记录损坏或回答写入失败时标记 `invalid`。这些情形会给出 `answer.reason`，预演则标记 `not-run`。只有 `ok` 才生成 `answer.md`。答题质量和后续实验由评审者根据题目要求决定。

### GPT 默认配置

每次准备运行时，将仓库 `config/pi/` 复制到本次独立 `agent/`，不读取或挂载宿主机的 models/settings/扩展：

- `openai-codex` 的请求默认使用 **Fast**：请求体加入 `service_tier: "priority"`，保留原有 reasoning/thinking。
- `openai-codex/gpt-6-astra` 的 `contextWindow` 固定为 **872000（872k）**；其他模型的上下文窗口不变。

单次、交互和所有角色均适用。lead 子 agent 继承 `/agent`，自动发现同一 Fast 扩展并读取同一 `models.json`，即使只有子 agent 使用 GPT 也生效。不修改 vendor，不改变模型选择和 `--thinking` 参数。Fast 是否获准由服务端决定，可能消耗更多额度；872k 是 pi 的模型元数据覆盖，不会提高服务端限制。

无需重建镜像；仅对新准备的运行生效，不修改已有运行或正在运行的容器。配置和扩展副本保留在每次运行的 `agent/models.json`、`agent/extensions/openai-codex-fast.ts`。

## 凭证与隔离边界

实际 agent 容器只挂载以下宿主机路径：

1. 本次 `workspace/` → `/workspace`，读写；
2. 本次全新 `agent/` → `/agent`，读写；
3. 本次 `sessions/` → `/sessions`，读写；
4. 若存在，**单文件** `~/.pi/agent/auth.json` → `/agent/auth.json`，读写。

非 `lead` 容器另用 `--tmpfs /opt/pi-lead:ro,size=64k` 将 `/opt/pi-lead` 遮盖为只读空 tmpfs，隐藏镜像内的 pi-lead 副本；`lead` 保留该目录用于加载扩展。

设置 `PI_CODING_AGENT_DIR=/agent`，不挂载宿主机 home、`~/.pi` 目录、pi 安装目录、其他仓库或 Docker socket。auth 不存在就跳过，不会在宿主机创建它；程序不解析/复制/手工改写 auth，只让容器内 pi 通过挂载读取及刷新。API key、相关 provider 配置以及代理变量（`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` 及其小写形式）只透传宿主机已设置且非空的白名单变量，使用 `-e NAME`，运行器日志、`command.json` 和 `meta.json` 中不包含变量值。完整清单见 `src/providers.ts`。provider 白名单最初依据 pi 1.7.0 的 `providers.md` 整理，不随镜像升级自动更新。

容器启动参数包含 `--add-host host.docker.internal:host-gateway`。启动时，代理 URL（也支持不带 scheme 的 `host:port`）中的回环主机 `127.0.0.1`/`localhost`/`[::1]` 会自动改写为 `host.docker.internal`，保留认证信息、端口和路径；`NO_PROXY`/`no_proxy` 原样透传，不做改写。宿主机环境变量本身不会被修改。

当前终端执行一次以下命令，后续运行无需重复添加代理前缀（端口按实际代理配置填写）：

```bash
export HTTP_PROXY=http://127.0.0.1:7897 HTTPS_PROXY=http://127.0.0.1:7897
```

**不要并发运行**，尤其不要让多个容器或宿主机 pi 同时刷新同一个 OAuth 凭证。运行器用 `runs/.run.lock` 阻止同仓库的并发运行，但无法协调其他仓库或宿主机 pi。被 SIGKILL/机器重启中断后，先确认没有残留 `my-bench-*` 容器和运行进程，再删除旧锁。

使用 root 容器便于刷新 token；Linux 宿主机上的产物可能归 root 所有。Docker 会在本次 agent 目录留下空 auth 挂载点，这是正常的，不是凭证副本。OAuth 刷新会写回原 auth 文件，是授权的唯一凭证更新通路。

这里是文件系统隔离，不是严格的秘密/网络隔离：agent 可以读到挂载的凭证和透传环境变量，网络不受限制，也可能访问宿主机暴露的网络服务。不要拿它执行不可信攻击题；不要公开 runs，会话和源码可能包含敏感信息。宿主机自定义 models.json、凭证 helper、AWS profile 和 Google ADC 文件不会自动进入容器，需要文件的认证方式暂不支持。

### 联合测试的已知上游行为

保留 pi-lead 副本原样，没有改写它的子进程启动逻辑。子 agent 继承 `PI_CODING_AGENT_DIR`、凭证和容器边界，模型/thinking 从本次 `lead.json` 读取，工具和提示词来自镜像内同一副本；完整消息保存在主会话 subagent 结果中。

**pi-lead 子进程不会原样继承主进程的 `-ns/-np/-a/-ne` flags**，而是使用副本的既有启动参数。因此带 `.pi/` 项目资源的题目在联合测试中可能影响子 agent。第一阶段没有修改/过滤题目配置，也没有改 vendor；正式做这类题前应人工检查该差异。独立 scout/worker/plain 测试的 flags 不受影响。

scout 的 tools 包含 bash，因此“只读侦察”是角色约定，**不是文件写入权限沙箱**。冒烟题显式要求写文件，scout 用 bash 完成了写入；正式侦察题请给出只读任务。

## 固定与同步 pi-lead

镜像固定安装 `@earendil-works/pi-coding-agent@1.10.0`。运行器不调用宿主机 pi。

```bash
node scripts/sync-pi-lead.ts                    # 默认 ~/Dev/pi-lead
# 或 node scripts/sync-pi-lead.ts /path/to/pi-lead

git diff -- vendor/pi-lead
docker build -t my-bench/base:pi-1.10.0 -f images/base/Dockerfile .
# 若有题源镜像，也重建它们
node --test tests/*.test.ts
git add vendor/pi-lead && git commit -m "Sync pi-lead snapshot"
```

脚本只读取来源仓库，复制 `package.json.files` 中的实际路径和 package.json 本身；不会修改外部 pi-lead 或 `~/.pi`，也不执行 npm 生命周期。VENDOR.md / VENDOR.json 记录来源 commit、同步 UTC 时间、整个来源工作区的未提交状态及副本内容 SHA-256。若工作区有改动，复制的是白名单内的**实际工作区内容**，所以不能只依赖 commit 复现。暂不支持 files 的 glob/否定规则，遇到会报错而不是悄悄扩大复制范围。

不要直接改 vendor 文件：运行前校验内容 hash，镜像中的快照标识也必须匹配；请在来源完成修改后显式同步。外部 pi-lead 的后续升级不会自动影响 benchmark。

## 产物

每次运行目录格式为 `runs/<task>_<model>_<thinking>_<role>_<timestamp>_<shortId>/`；其中 `<model>` 是去掉 `<provider>/` 前缀后再安全化的模型 ID，`<shortId>` 是随机 8 位短 ID。时间戳使用北京时间（UTC+8），格式为 `2026-12-04T09-30-00-000+0800`，不受宿主机时区影响；`meta.json` 内的时间字段仍使用 UTC ISO 格式：

| 路径 | 内容 |
|---|---|
| `result.json` | 供外层 Agent 读取的单次运行摘要，格式见上文 |
| `answer.md` | 成功提取的主会话最终回答，保留 Markdown |
| `meta.json` | 请求配置、Git 题源及固定版本（`repo`）、初始 Git 树（`baselineTree`）、精简结果（`cleanup`）、实际镜像 ID、pi 版本、pi-lead 来源/快照、基线 commit、起止时间、耗时毫秒、退出码、信号和收集错误 |
| `prompt.md` | 此次首条消息的快照 |
| `command.json` | 实际 Docker argv，凭证只有变量名和挂载路径 |
| `agent/` | 本次独立 pi 配置（含 models.json 和 Fast 扩展）、角色提示词、lead.json，以及 pi 自己生成的状态 |
| `workspace/` | 独立 Git 仓库及 agent 修改后的代码，成功精简后移除 |
| `sessions/*.jsonl` | 主会话完整记录；子 agent 完整消息在 subagent 工具结果 details.results[].messages |
| `events.jsonl` | 仅非交互：原始 JSON 事件流，不拿它重复累计 usage |
| `stderr.log` | 仅非交互：原始标准错误 |
| `diff.patch` | 对初始基线的 binary-safe Git diff，包含未忽略的新文件、修改和删除 |
| `usage.json` | 主模型、各子 agent、额外会话开销及合计，含调用明细、实际主模型、警告/失败记录 |
| `baseline.git/` | 宿主机保留的可信初始 Git 元数据，不挂载，防止 agent 改写 .git/config 后触发宿主机 hooks/filters。预演时跳过，成功精简后移除 |

收集使用可信 Git 元数据和临时 index 执行 `git add -A` + `git diff --cached <baseline>`，不向 workspace 新增提交、不改 workspace 的 index、不 reset 掉产物。workspace 因 agent 修改而 dirty 是正常现象，新增文件仍显示为 untracked；它不是一次伪造的“干净提交”。遵守 `.gitignore`，不收集忽略的新文件、空目录或 Git 无法表达的文件元数据。

usage 从持久化 sessions 读取，按 LF 分隔 JSONL；不会重复累加事件流中的 message_end/agent_end。`main` 累加 assistant usage；`subagents.total/byAgent/calls` 仅累加 `details.results[].usage`，不再加里面的 messages（否则双计）。`overhead` 另收集 usage/compaction/branch_summary 条目的开销；`total = main + subagents.total + overhead`。

每份用量包含 `input/output/cacheRead/cacheWrite/totalTokens/cost/turns`。cost 是 pi 模型目录的美元估算，不等于账单，OAuth 套餐也不一定按此计费；reasoning 已包含在 output，不重复加。分支/fork 的复制 entry 会去重，中断产生的坏行会给出警告而不吞掉整份结果。强制中止且未落盘的调用无法从 session 恢复其 usage；子 agent 统计忠实使用上游摘要。

## 验证

```bash
node --test tests/*.test.ts
```

测试覆盖回答提取、JSON 命令输出、离线模型查询、参数、角色解析/扩展、交互 argv、凭证环境白名单、目录复制隔离、GPT Fast/872k 配置及 thinking 保留、lead 配置、会话/子 agent 去重、坏行与失败处理、新增/删除/二进制 diff、空仓库及被 agent 改写 Git 配置/历史的场景。题源下载用本地 Git 仓库模拟，覆盖固定版本、离线缓存、子目录隔离和工作区精简。测试临时文件只在本仓库 `runs/` 中创建并清理，使用模拟的 Docker 命令和 pi 模块，不联网、不调用真实 Docker 或模型。

历史版本曾完成真实 Docker 的 plain/scout/worker/lead 单次冒烟，详见 [SMOKE.md](SMOKE.md)。其中 lead 单次模式属于旧版行为，当前 lead 固定交互 TUI；历史记录不代表本次 Node 22 镜像的模型验证。交互 TUI 未自动操作，只检查最终 `-it`/pi 参数及子模型覆盖。
