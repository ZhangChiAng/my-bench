# 文件清单

以下全部位于 `~/Dev/my-bench/`；未修改外部 pi-lead 或 `~/.pi` 配置。

## 项目文件

- `package.json`：ES module、Node 22 要求和原生运行/测试/同步命令，无依赖。
- `.gitignore` 排除题源缓存、运行产物、本机工具及系统临时文件。
- `.dockerignore`：基础镜像仅接收 Dockerfile 和 pi-lead 副本，不带任务或凭证。
- `AGENTS.md` 说明外层 Agent 如何使用评测工具和开发运行器。
- `README.md`：中文使用指南、隔离边界、产物统计口径和已知限制。
- `FILES.md`：逐文件清单。
- `SMOKE.md`：实际构建、四角色冒烟用量、精确产物路径和交互参数验证记录。
- `images/base/Dockerfile`：构建包含 Node 22、pi 1.10.0、Git、ripgrep、bash 和副本的基础镜像。
- `images/README.md`：基础镜像构建上下文及后续 FROM 派生工具链镜像的说明。
- `config/pi/models.json`：固定 `openai-codex/gpt-6-astra` 的 872k 上下文覆盖，每次运行复制到独立 agent 目录。
- `config/pi/extensions/openai-codex-fast.ts`：为 Codex 请求设置 priority（Fast），不改 thinking；主 agent 显式加载，子 agent 自动发现。
- `scripts/sync-pi-lead.ts`：按来源 package.json.files 白名单同步，并记录 commit、工作区状态、时间和内容 hash。
- `src/cli.ts` 解析 run、models 和 suite 命令，提供人类可读或 JSON 输出以及进程退出码。
- `suites/{cheap,flagship}.json` 是可编辑的模型与推理档位清单示例。
- `src/suites.ts` 校验清单名称、模型和档位，生成有序的单次运行配置。
- `src/rounds.ts` 固定每轮配置和镜像，串行运行，保存进度及外层评审。
- `src/ofox.ts` 读取 OFOX 公开目录，生成协议、推理和用量元数据。
- `src/image.ts` 检查镜像版本、快照标识和可选认证文件。
- `src/models.ts` 从选定镜像离线查询 pi 模型和支持的推理档位，按需合并 OFOX 快照。
- `src/answer.ts` 跟踪主会话的最终回答和来源，保存 answer.md。
- `src/result.ts` 生成 result.json 和 CLI 共用的运行摘要。
- `src/common.ts`：共享类型/常量、Node 版本检查、安全复制、Git 隔离和命令格式化。
- `src/roles.ts`：从副本发现角色、解析 frontmatter、生成角色提示词和 lead.json、拼接含 Fast 扩展的 pi 参数；lead 固定交互 TUI，plain 可选交互，scout/worker 固定单次 JSON 模式。
- `src/providers.ts`：依据 pi providers.md 维护允许透传的环境变量名。
- `src/run.ts`：准备独立运行和仓库固定的 pi 配置副本、提交基线、挂载目录、核对镜像、运行 Docker 并记录元数据。
- `src/sources.ts` 校验 GitHub 题源，按提交缓存源码，提取指定子目录并检查链接。
- `src/cleanup.ts` 比较运行前后的工作区指纹，按题目设置精简成功且无改动的运行。
- `src/collect.ts`：用可信 Git 元数据生成完整 diff，解析主会话和子 agent usage 并去重。
- `tasks/01/{prompt.md,task.json}` 是 Airflow XCom 日志溯源题，源码取自独立仓库 [my-bench-airflow](https://github.com/ZhangChiAng/my-bench-airflow)。
- `tasks/_smoke/task.json`：冒烟题镜像配置，空对象选择基础镜像。
- `tasks/_smoke/prompt.md`：要求读文件并写小文件，lead 模式先派 scout 再派 worker。
- `tasks/_smoke/repo/greeting.txt`：冒烟题的输入文本。
- `tasks/_smoke/repo/AGENTS.md`：题目上下文约束，用于确认没有禁用上下文文件。
- `tests/answer.test.ts` 验证正文、原始位置、异常中断和多会话歧义处理。
- `tests/cli-output.test.ts` 验证单次运行、预演、失败退出和 JSON 输出与磁盘摘要的一致性。
- `tests/models.test.ts` 使用模拟的 Docker 和 pi 模块验证离线目录、认证边界和查询参数。
- `tests/ofox.test.ts` 验证公开目录过滤、协议选择、价格换算和异常处理。
- `tests/suites.test.ts` 验证清单加载、顺序和精确校验。
- `tests/rounds.test.ts` 模拟目录和容器，验证同步、预演、重试、评审和答对即停。
- `tests/core.test.ts`：参数、角色、环境透传、Docker 参数、GPT 默认配置及隔离、安全复制和快照的单元测试。
- `tests/pi-config.test.ts`：Fast 请求扩展的 provider 限定、payload 校验及 thinking 保留测试。
- `tests/collect.test.ts`：usage 统计/去重/异常及新增、删除、二进制、历史变化等 diff 回归测试。
- `tests/sources.test.ts` 用本地 Git 仓库模拟下载，验证版本固定、离线缓存、文件完整性和目录边界。
- `tests/cleanup.test.ts` 验证精简条件、忽略文件、权限、链接和 Git 历史变化。
- `tests/tasks.test.ts` 验证题源配置、工作区隔离、预演、运行收集与精简结果。

## 原样复制的 pi-lead 白名单文件

以下业务文件与同步时的来源一致，没有为了 benchmark 修改其行为：

- `vendor/pi-lead/package.json`：副本包信息、发布白名单、peerDependencies 和扩展入口。
- `vendor/pi-lead/index.ts`：pi-lead 扩展入口。
- `vendor/pi-lead/src/agents.ts`：上游 agent 定义发现和解析。
- `vendor/pi-lead/src/config.ts`：上游 lead.json 位置和子 agent 覆盖配置。
- `vendor/pi-lead/src/index.ts`：上游 subagent 工具、子进程执行及完整结果/usage 记录。
- `vendor/pi-lead/src/lead.ts`：上游 lead 工具模式和提示词注入逻辑。
- `vendor/pi-lead/agents/scout.md`：侦察角色的原始 frontmatter 和系统提示词正文。
- `vendor/pi-lead/agents/worker.md`：实现角色的原始 frontmatter 和系统提示词正文。
- `vendor/pi-lead/plan-format.md`：lead 规划格式提示词。
- `vendor/pi-lead/README.md`：来源包的中文说明。
- `vendor/pi-lead/CHANGELOG.md`：来源包的版本变更记录。
- `vendor/pi-lead/VENDOR.md`：同步脚本生成的人类可读来源记录。
- `vendor/pi-lead/VENDOR.json`：同步脚本生成的机器可读来源记录及内容 SHA-256。

## 不进入 Git 的本机文件

- `.cache/sources/` 存放各题源指定提交的 Git 缓存，仅供宿主机使用。
- `runs/rounds/<roundId>/` 保存计划、模型配置快照、运行进度和外层评审记录。
- `runs/` 保存每次运行的会话、diff、用量、元数据及按配置保留的工作区。历史冒烟记录见 SMOKE.md。
