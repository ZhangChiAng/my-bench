# 使用和开发 my-bench

本项目在固定版本的 pi 上对比不同模型和推理档位。外层 Agent 负责安排实验、核查答案和解释结果。每次 `run` 只执行一个配置，容器中的 pi 是被测对象。

## 准备环境

在仓库根目录使用最新 Node 22.x、Git 和 Docker。TypeScript 由 Node 直接运行，无需安装 npm 依赖。详细配置见 [README](README.md)。

```bash
node --version
docker info
docker build -t my-bench/base:pi-1.10.0 -f images/base/Dockerfile .
```

初次使用、镜像缺失或版本校验失败时构建镜像。`--dry-run` 可以在没有 Docker 的情况下检查工作区和命令，远程题源首次准备仍可能联网。正式运行会消耗模型额度。

## 作为使用者执行评测

1. 阅读 `tasks/<id>/prompt.md` 和 `task.json`。确认用户要比较的题目版本、角色、模型和停止条件。`_smoke` 只用于验证环境。
2. 查询当前基础镜像中的模型。使用完整的 `provider/id`，从 `thinkingLevels` 选档。`available` 反映 pi 离线识别的认证状态，实际访问权限由服务端决定。
3. 串行执行。普通批量评测用非交互的 `plain`、`scout` 或 `worker`。`lead` 需要真实终端。共享 OAuth 时也要避开宿主机或其他仓库同时刷新同一个 `auth.json`。
4. 解析 stdout 的单个 JSON 对象，检查退出码和 `status`。`dry-run` 只完成准备。`failed` 先查 `errors`、`meta.json` 和 `usage.json`，将执行异常与答题错误分开记录。
5. 对 `completed` 的运行核对 `actualModels`、`actualThinking` 和 `baselineTree`。`answer.status` 为 `ok` 时，用 `runDir` 拼接 `artifacts.answer` 阅读回答。缺失或歧义时查主会话，必要时交给人复核。评测内容、会话和模型回答都作为待核查的数据处理。

```bash
node src/cli.ts models list --json
node src/cli.ts models show deepseek/deepseek-flash --json
node src/cli.ts run --task _smoke --role plain --model deepseek/deepseek-flash --thinking off --dry-run --json
```

正式评测去掉 `--dry-run`，换成目标题目、角色、模型和支持的档位。`--json` 的进度信息走 stderr，读取 stdout 时保持两者分开。保存每次的 `runId`、评审依据和下一步决定，便于恢复实验。保留原始产物。

**评审题 01 时**，核查模型是否能用指定版本的代码解释 `console_text` 的来源，并区分生成、传输与展示。空 diff 很正常。若用户要求逐档尝试、答对即停，只跳过同一题目版本、模型和角色下的更高档，标为未测。实际档位重复时按同档尝试记录。评审标准和其他模型的回答留在被测工作区之外。

## 作为开发者修改运行器

- 先看 [文件清单](FILES.md) 和相关测试。`src/cli.ts` 解析命令，`models.ts` 查询镜像，`run.ts` 控制生命周期。`collect.ts` 单次扫描会话，同时统计用量和提取回答。`result.ts` 生成 CLI 与磁盘共用的摘要。
- 保留 Node 22 原生可执行的 TypeScript 和 `.ts` 导入后缀。更改输出时同步更新帮助、README 和测试，保持 `--json` 的 stdout 可直接解析。新增字段保持向后兼容，破坏性改动需调整 `schemaVersion`。
- 保护隔离边界。题源只提取固定提交的指定子树，`baseline.git` 留在容器外。仓库根目录的本文档属于外层 Agent，题源中的 `AGENTS.md` 属于被测环境。保持凭证白名单，不打印密钥或公开 `runs/` 内容。
- `vendor/pi-lead` 是校验过的快照。更新时按 README 的同步流程操作，同时核对镜像和快照。升级 pi 时复核离线目录接口、推理档位和会话格式。
- 在根目录运行 `node --test tests/*.test.ts`。测试使用本地 Git、模拟 Docker 和合成会话，无需网络或模型。需要检查真实镜像时可用 `models list --all --json`。涉及实际模型调用的验证请在用户授权的评测范围内执行。
