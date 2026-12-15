# 镜像

## 基础镜像

从 **my-bench 仓库根目录** 构建，不能把 `images/base/` 当构建上下文，因为需要复制 `vendor/`：

```bash
docker build -t my-bench/base:pi-1.10.0 -f images/base/Dockerfile .
```

基础镜像为 `node:22-bookworm-slim`，安装 git、ripgrep、bash、ca-certificates，以及固定的 `@earendil-works/pi-coding-agent@1.10.0`。pi-lead 副本在 `/opt/pi-lead`，默认 root 用户、工作目录 `/workspace`。不运行 `pi install`，也不复制宿主机的 pi 配置。

`.dockerignore` 只允许基础 Dockerfile 和 vendor 副本进入基础镜像上下文；任务、runs、凭证、Git 历史和宿主机工具都不进入镜像。旧版镜像曾通过[真实 subagent 冒烟测试](../SMOKE.md)，验证了 pi 扩展加载器能够解析 `/opt/pi-lead` 的 peerDependencies。

运行器会检查镜像内的 pi 版本和 pi-lead 内容快照标识，随后用解析出的 image ID 启动，避免标签在检查后移动。升级 pi 或同步 pi-lead 副本后必须重建基础镜像及依赖它的题源镜像。

运行模式由角色固定：`lead` 使用交互 TUI（`docker run -it`），需要真实终端；`plain`、`scout`、`worker` 使用单次 JSON 模式（`-p --mode json`）。

## 题源镜像（本阶段不构建）

例如在 `images/my-repo/Dockerfile` 中添加 Python 工具链：

```dockerfile
FROM my-bench/base:pi-1.10.0
RUN apt-get update \
	&& apt-get install -y --no-install-recommends python3 python3-venv \
	&& rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
```

使用该目录自己的上下文，避免根目录 `.dockerignore` 的白名单影响附加文件：

```bash
docker build -t my-bench/my-repo:local -f images/my-repo/Dockerfile images/my-repo
```

在题目的 `task.json` 中选择：

```json
{ "image": "my-bench/my-repo:local" }
```

不要把题目代码或凭证烘焙进镜像；运行器会挂载独立 workspace。派生镜像须保留 pi 的安装路径、`/opt/pi-lead`、root 用户和 `/workspace`，不要添加会拦截 `pi ...` 命令的 ENTRYPOINT。

仅 pi 包版本和 pi-lead 内容固定；Node 基础镜像、apt 包和 npm 传递依赖未全部锁 digest。每次运行保存实际 image ID，保留该镜像可提高复现性。
