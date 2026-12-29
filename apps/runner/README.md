# @autosdd/runner

AutoSDD 的远程沙箱运行器。控制面（`apps/server`）把每个任务运行分配到一个运行器沙箱；Agent 运行时脚本在沙箱内执行，只通过本地 LLM 代理访问控制面的 LLM 网关，因此模型 API Key 不会进入沙箱。

> Phase 1 范围：运行时只做**一次** LLM 调用（无工具循环），用于打通端到端链路与失败语义。工具执行、文件系统策略、网络代理白名单尚未接线。

## 安全模型

- 控制面 → 运行器：HTTP + `Authorization: Bearer $RUNNER_TOKEN`，常量时间比较。生产部署应把运行器绑定到内网地址，并用防火墙限制来源。
- 运行器 → 控制面 LLM 网关：每个沙箱一个短期 `sandboxToken`；运行器只在本地代理里注入该令牌，**沙箱内进程永远看不到令牌或模型 Key**。
- `bwrap` 驱动：`--unshare-all`（网络、PID、IPC、UTS、user）、`--die-with-parent`、只读 rootfs、独立 workspace 与 run 目录、`--clearenv`、`--cap-drop ALL`。
- `mock` 驱动：不提供任何隔离，仅用于 macOS/本地开发与测试。启动时会打印警告，且**不会**自动回退——必须显式设置。
- 运行器不会把令牌写入日志；作业文件以 0600 写入，沙箱停止时删除。

## 快速开始（本地 mock）

```bash
cd apps/runner
cp .env.example .env
# 把 RUNNER_TOKEN 改成随机值，例如：openssl rand -hex 32
pnpm dev
```

然后在 AutoSDD 的「沙箱管理 → 主机」中登记：

- 地址：`http://127.0.0.1:4300`
- 令牌：与 `RUNNER_TOKEN` 相同

工作流选择沙箱配置后运行任务即可。`mock` 驱动会创建临时 workspace 并用本机 Node 执行运行时脚本。完整的使用与验证步骤（含负向测试和 `bwrap` 部署）见 [远程沙箱使用与验证](../../docs/guide/sandbox.md)。

## 生产（Linux + bubblewrap）

```bash
apt-get install -y bubblewrap
RUNNER_DRIVER=bwrap RUNNER_TOKEN=... pnpm start
```

### 准备 rootfs

`bwrap` 驱动要求 `RUNNER_ROOT` 之外存在一个已安装 Node 的 rootfs 目录，并把配置里的 `rootfsRef` 指向它。运行器以只读方式把该目录挂载为 `/`：

```bash
# 示例：用 debootstrap 构建最小 Debian rootfs（需 root）
debootstrap --variant=minbase bookworm /var/lib/autosdd/rootfs/node22
cp /usr/bin/node /var/lib/autosdd/rootfs/node22/usr/local/bin/node
```

要求：

- rootfs 内存在 `node`（`RUNNER_SANDBOX_NODE`，默认 `node`，按 PATH 解析）。
- 沙箱内可执行文件路径为 `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`。
- 配置中的 `mounts` 源路径必须存在于运行器主机，目标路径必须已存在于 rootfs。
- 每个沙箱有独立 workspace（挂载为 `/workspace`）和 run 目录（挂载为 `/run`）。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `RUNNER_TOKEN` | 必填 | 与控制面共享的访问令牌，≥16 字符 |
| `RUNNER_HOST` | `127.0.0.1` | 监听地址 |
| `RUNNER_PORT` | `4300` | 监听端口 |
| `RUNNER_DRIVER` | `mock` | `bwrap` 或 `mock`（显式选择，无自动回退） |
| `RUNNER_ROOT` | `./data/runner` | 作业/沙箱文件根目录 |
| `RUNNER_BWRAP_PATH` | `/usr/bin/bwrap` | bubblewrap 可执行文件 |
| `RUNNER_SANDBOX_NODE` | `node` | 沙箱内 Node 可执行文件 |
| `RUNNER_CAPACITY` | `4` | 并发沙箱上限 |
| `RUNNER_MAX_TTL_SECONDS` | `86400` | 沙箱最长存活时间 |
| `RUNNER_CLEANUP_INTERVAL_MS` | `30000` | 过期沙箱清理间隔 |
| `RUNNER_VERSION` | `1.0.0` | 健康检查返回的版本 |
| `RUNNER_LOG_LEVEL` | `info` | Pino 日志级别 |

## HTTP API

所有接口都需要 Bearer 令牌。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/health` | 版本、驱动、容量、当前沙箱数 |
| `POST` | `/v1/sandboxes` | 创建沙箱，返回 `workspaceRef` / `expiresAt` |
| `POST` | `/v1/sandboxes/:id/exec` | 执行步骤，NDJSON 流式返回 `delta` / `done` / `error` |
| `DELETE` | `/v1/sandboxes/:id` | 停止并清理沙箱 |

创建请求包含沙箱规格、LLM 网关地址与短期 `sandboxToken`。执行请求包含作业 ID、步骤信息、提示词与模型参数；运行器写入 job 文件后启动 `runtime/agent-runtime.mjs`。

## 与设计文档的差异

`docs/design/11-sandbox.md` 原方案是运行器向控制面租约、mTLS 双向认证。Phase 1 改为控制面主动 HTTP 调用 + Bearer 令牌，以减少握手与部署复杂度；主机注册、容量、状态、令牌轮换的语义保持兼容，后续可替换传输层而不影响上层。
