# 远程沙箱：使用与验证

> 所属：[AutoSDD 使用指南](README.md)
> 适用版本：Phase 1（2026-11-06）
> 设计细节见 [远程沙箱执行设计](../design/11-sandbox.md)，功能状态见 [功能清单](../FEATURES.md)。

本文覆盖两件事：**怎么把远程沙箱用起来**，以及**怎么验证它真的生效**（而不是静默回退到本机执行）。

Phase 1 的能力边界：

- 工作流可以绑定一个「沙箱配置」，绑定的步骤交给远程 runner 在沙箱内执行；
- 沙箱内 Runtime 目前只做**一次 LLM 调用**，还没有工具循环、文件读写或命令执行；
- 驱动有两种：`mock`（本机进程，无隔离，仅用于开发/测试）和 `bwrap`（Linux + Bubblewrap，生产用）；
- **不做静默降级**：沙箱创建失败、主机不可用或作业失败时，步骤直接失败并给出错误信息。

---

## 1. 架构与安全边界

```
控制面（Fastify，127.0.0.1:4000）
  Orchestrator ── 选择主机、创建沙箱、下发作业
  Sandbox Manager ── 实例状态机、TTL、作业记录
  LLM Gateway ── 持有模型 API Key，校验 sandboxToken
        ▲
        │ HTTP + Bearer RUNNER_TOKEN
        ▼
Runner（apps/runner，默认 127.0.0.1:4300）
  沙箱管理 ── mock / bwrap 驱动
  本地 LLM 代理 ── mock 走 TCP，bwrap 走 Unix Socket
        ▲
        ▼
沙箱内 Runtime（runtime/agent-runtime.mjs）
  读取作业 JSON，发一次模型请求，按 NDJSON 回传增量与结果
```

关键约束：

- 模型 API Key 只存在于控制面；runner 与沙箱内进程都拿不到。
- 每个沙箱获得一枚随机 `sandboxToken`，控制面只保存其 SHA-256 哈希；runner 用它访问 Gateway，沙箱内进程连令牌也看不到。
- runner 访问控制面使用 `RUNNER_TOKEN`（Bearer），API 与日志都不会返回或记录明文令牌。
- 沙箱作业文件只包含 `jobId / stepKey / stepName / agentName / systemPrompt / userPrompt / model.modelId / model.maxTokens / timeoutSeconds`，没有任何密钥字段。

---

## 2. 启动 Runner

要求 Node ≥ 22.13、pnpm 11。`mock` 驱动可在 macOS / Linux 运行；`bwrap` 仅支持 Linux。

```bash
# 仓库根目录安装依赖（首次）
pnpm install

cd apps/runner
cp .env.example .env
# 编辑 .env：设置 RUNNER_TOKEN（至少 16 个字符），开发环境保持 RUNNER_DRIVER=mock
pnpm start
```

看到以下日志说明启动成功：

```text
Server listening at http://127.0.0.1:4300
sandbox runner listening {"driver":"mock","capacity":4}
```

`mock` 驱动启动时会打印警告：不提供隔离，仅用于本地开发与测试。

### Runner 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `RUNNER_TOKEN` | **必填** | 与控制面登记主机时填写的令牌一致，至少 16 字符 |
| `RUNNER_HOST` | `127.0.0.1` | 监听地址；生产建议绑定内网地址并限制来源 |
| `RUNNER_PORT` | `4300` | 监听端口 |
| `RUNNER_DRIVER` | `mock` | `mock`（无隔离）或 `bwrap`（Linux 隔离） |
| `RUNNER_ROOT` | `./data/runner` | 沙箱 workspace 与作业文件根目录，内部会解析为绝对路径 |
| `RUNNER_BWRAP_PATH` | `/usr/bin/bwrap` | bwrap 可执行文件路径 |
| `RUNNER_SANDBOX_NODE` | `node` | 沙箱内执行 Runtime 的 Node 路径 |
| `RUNNER_CAPACITY` | `4` | 并发沙箱上限 |
| `RUNNER_MAX_TTL_SECONDS` | `86400` | 沙箱最长存活时间（同时受 Profile TTL 限制） |
| `RUNNER_CLEANUP_INTERVAL_MS` | `30000` | 过期沙箱清理间隔 |
| `RUNNER_VERSION` | `1.0.0` | 健康检查返回的版本号 |

---

## 3. 登记并检测主机

### 界面操作

1. 打开 <http://127.0.0.1:4000/sandboxes> → 「主机」页签 → **+ 登记主机**；
2. 填写名称（如 `local-mock`）、运行器地址 `http://127.0.0.1:4300`、访问令牌（与 `RUNNER_TOKEN` 一致）、并发容量；
3. 保存后点击 **检测连接**。

**期望**：主机状态变为「在线」，检测结果包含 `driver: mock`、`version: 1.0.0`。

- 令牌留空时由服务端生成，**只显示一次**；必须立刻写入 runner 的 `RUNNER_TOKEN`。
- 新建主机初始为 `OFFLINE`，只有通过「检测连接」才会变成 `ONLINE`，而调度只选择 `ONLINE` 且有容量的主机。
- 需要停止接收新沙箱时，可把主机切到 `DRAINING`；已有沙箱不受影响。

### API 等价操作

```bash
# 登记主机（token 可省略，由服务端生成并在响应中返回一次）
curl -s -X POST http://127.0.0.1:4000/api/sandbox-hosts \
  -H 'content-type: application/json' \
  -d '{"name":"local-mock","endpoint":"http://127.0.0.1:4300","token":"your-runner-token-at-least-16","capacity":4}'

# 检测连接（把 <hostId> 换成上一步返回的 id）
curl -s -X POST http://127.0.0.1:4000/api/sandbox-hosts/<hostId>/check

# 排空 / 恢复
curl -s -X POST http://127.0.0.1:4000/api/sandbox-hosts/<hostId>/status \
  -H 'content-type: application/json' -d '{"status":"DRAINING"}'
```

---

## 4. 沙箱配置（Profile）

迁移 `003_sandboxes` 会写入默认配置 **Node 22 沙箱**（`sbp_default_node22`，`ACTIVE`）。可以在「沙箱配置」页签编辑或新建。

| 字段 | 默认 | 说明 |
|---|---|---|
| `rootfsRef` | `/var/lib/autosdd/rootfs/node22` | 沙箱根文件系统目录；`bwrap` 驱动要求该目录存在且包含 `node` |
| `resources` | 2 CPU / 2048 MB / 256 pids / 4096 MB disk / 256 MB tmpfs | 资源上限（Phase 1 记录并下发，尚未接入 cgroups） |
| `network.mode` | `llm-proxy` | `bwrap` 当前只接受 `llm-proxy`；`mock` 不做网络隔离 |
| `tools` | 允许 `/workspace` 读写 | 工具策略快照，Phase 1 尚未执行工具循环 |
| `mounts` | 空 | 额外挂载；目标必须是绝对路径且不能覆盖受保护目录 |
| `env` | 空 | 注入沙箱的环境变量（`KEY=VALUE`），不允许覆盖 `PATH`、`HOME`、`JOB_PATH` 等 |
| `ttlSeconds` | 7200 | 沙箱最长存活时间，同时受 runner 上限约束 |
| `idleTimeoutSeconds` / `approvalTtlSeconds` | 600 / 1800 | 预留字段 |
| `status` | `ACTIVE` | 停用后不能被新工作流绑定 |

删除限制：

- 被工作流引用、或存在活跃沙箱实例时，删除返回 409；
- 运行中的 run 使用启动时冻结的 Profile 快照，修改配置只影响新的 run。

---

## 5. 绑定工作流并运行

1. 进入「工作流」→ 编辑一个工作流（或新建）；
2. 在「执行环境」下拉选择 **Node 22 沙箱**（不选则保持本机执行）；
3. 保存后新建任务并启动。

**期望的执行序列**（任务详情 → 事件，或 `/api/runs/:runId/events`）：

```text
RUN_STARTED → STEP_STARTED → SANDBOX_ALLOCATING → SANDBOX_READY
→ 模型增量输出 → STEP_SUCCEEDED → SANDBOX_STOPPING → SANDBOX_STOPPED → RUN_SUCCEEDED
```

同时在「沙箱管理 → 沙箱实例」可以看到本次 run 的实例：

- 状态依次经过 `ALLOCATING → READY → RUNNING → STOPPING → STOPPED`；
- `jobCount = 1`，作业状态 `SUCCEEDED`，`workspaceRef` 指向 runner 上的绝对路径；
- runner 日志出现 `POST /v1/sandboxes` → `POST /v1/sandboxes/:id/exec` → `DELETE /v1/sandboxes/:id`；
- 执行结束后 `RUNNER_ROOT/jobs/` 下的作业文件已被清理。

沙箱不可用时的行为：

- 没有任何 `ONLINE` 主机 → 任务失败，错误包含「没有可用的沙箱主机」；
- runner 不可达或创建失败 → 任务失败，错误包含 `SANDBOX_RUNNER_UNAVAILABLE` / 创建失败信息；
- 作业执行失败 → 步骤失败，沙箱停止，run 失败；
- 以上情况都**不会**退回本机进程执行。

---

## 6. 手动验证清单

按顺序执行，每项都应与「期望」一致。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 启动 runner，登记主机并「检测连接」 | 主机 `ONLINE`，返回 `driver: mock` 与版本号 |
| 2 | 给工作流绑定沙箱配置，运行任务 | 任务 `SUCCEEDED`，步骤有 Markdown 产物 |
| 3 | 打开沙箱实例列表 | 每个 run 一条实例，终态 `STOPPED`，`jobCount = 1` |
| 4 | 打开实例详情 | 作业 `SUCCEEDED`，有开始/结束时间；无错误 |
| 5 | 查看任务事件 | 包含 `SANDBOX_ALLOCATING / READY / STOPPING / STOPPED` |
| 6 | 检查 runner 日志 | 创建、执行、删除三个请求各一次；无令牌或 Key 明文 |
| 7 | 检查 `RUNNER_ROOT/jobs/` | 执行后为空 |
| 8 | 停掉 runner，再运行绑定沙箱的任务 | 任务失败且提示 runner 不可用；**不产生步骤产物，不回退本机** |
| 9 | 运行一个「本机执行」的工作流 | 成功，且沙箱实例不新增 |
| 10 | 删除 `RUNNING` 状态的沙箱实例 | 返回 409（仅终态实例可删除） |
| 11 | 删除仍被工作流引用的配置 / 有活跃实例的主机 | 返回 409 |
| 12 | 用错误令牌登记主机并检测 | 检测失败，主机不会变成 `ONLINE` |
| 13 | 不带令牌访问 Gateway | `401`；作业/步骤不匹配时 `403` |
| 14 | 用真实模型运行沙箱任务 | 沙箱内能出结果；runner 配置与作业 JSON 中没有任何 API Key |

第 13 项的快速检查：

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:4000/internal/sandbox/llm \
  -H 'content-type: application/json' -d '{}'
# 期望：401
```

第 14 项的观察点：

- 控制面 `apps/server/.env` 或「模型管理」中保存的 Key 不进入 runner；
- runner 只收到 `llmGatewayUrl` 与短期 `sandboxToken`；
- 作业文件字段固定（见 [jobs.ts](../../apps/runner/src/jobs.ts)），没有 `apiKey` 槽位；
- 沙箱内请求由 runner 本地代理转发到控制面 Gateway，由 Gateway 注入真实 Key。

---

## 7. 自动化验证

```bash
pnpm test                 # server 150 + web 24 + runner 1
pnpm test:coverage        # 服务端覆盖率门禁：lines≥75 / branches≥70 / funcs≥75
pnpm build && pnpm e2e    # Playwright 冒烟（含 /sandboxes 页面）
```

只跑沙箱相关：

```bash
pnpm --filter @autosdd/server exec vitest run test/integration/sandboxes.test.ts
pnpm --filter @autosdd/server exec vitest run test/unit/runner-client.test.ts
pnpm --filter @autosdd/runner test
```

覆盖范围：

- **集成测试**（伪 runner，带 Bearer 校验）：配置/主机/实例 CRUD、主机检测与排空、每 run 一个沙箱、作业成功与失败、runner 停止失败、无主机与 runner 不可用、网关 401/403、删除保护。
- **runner-client 单元测试**：健康检查归一化、创建响应校验、NDJSON 增量与结束事件、错误脱敏、无 `done` 事件、runner 不可达。
- **runner 单元测试**：相对 `RUNNER_ROOT` 下作业文件必须返回绝对路径（子进程 cwd 是 workspace，相对路径会 ENOENT）。

---

## 8. 在 Linux 上使用 bwrap

`bwrap` 提供命名空间隔离，是 Phase 1 的生产驱动。macOS 无法运行，需要 Linux 主机或虚拟机。

### 准备

```bash
sudo apt install bubblewrap
bwrap --version
```

准备一个包含 Node 运行时的根文件系统目录（可由容器导出），作为 Profile 的 `rootfsRef`。该目录需要包含 `node` 及其动态库依赖。

### 启动

```bash
cd apps/runner
RUNNER_TOKEN=<与主机登记一致的令牌> \
RUNNER_DRIVER=bwrap \
RUNNER_BWRAP_PATH=/usr/bin/bwrap \
RUNNER_SANDBOX_NODE=/usr/bin/node \
RUNNER_ROOT=/var/lib/autosdd/runner \
pnpm start
```

### 验证隔离

1. 任务能在沙箱内成功执行；
2. 沙箱进程看不到宿主目录（除 Profile 显式挂载与只读 rootfs）；
3. 沙箱使用只读 rootfs、`--unshare-all`、`--clearenv`、`--cap-drop ALL`，`/workspace` 可写，`/run` 仅用于 Runtime 与 LLM socket；
4. `network.mode` 必须为 `llm-proxy`，否则执行会被拒绝；
5. 沙箱结束后 workspace 与运行目录被删除（`RUNNER_ROOT/sandboxes/` 下可能留下空的实例目录）。

### Phase 1 的隔离缺口

- 未接入 cgroups（CPU/内存/pids 上限目前只是记录）；
- 未接入 seccomp；
- 未实现网络代理白名单（仅 Unix Socket 暴露 LLM 通道）；
- rootfs 需要预置，未接 OCI 镜像分发。

---

## 9. 排障

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 启动即报“RUNNER_TOKEN 必须至少 16 个字符” | 令牌太短或未设置 | 设置 ≥16 字符的 `RUNNER_TOKEN` |
| “检测连接”失败 / 401 | 主机登记的令牌与 runner 不一致 | 使用编辑主机更新令牌，或统一两边的值 |
| “没有可用的沙箱主机” | 没有 `ONLINE` 主机，或容量已满 | 登记并检测主机；检查 `capacity` 与活跃沙箱数 |
| `SANDBOX_RUNNER_UNAVAILABLE` | runner 未启动、地址错误或网络不通 | 确认 runner 监听地址与端口；重新检测连接 |
| `SANDBOX_BUSY` | 同一沙箱已有作业在执行 | 正常情况下不会出现；检查是否有并发调用 |
| `SANDBOX_EXPIRED` | 沙箱超过 TTL | 重新运行任务；必要时调大 Profile TTL |
| `rootfs 不存在或不是目录` | bwrap 的 `rootfsRef` 未准备 | 准备 rootfs 目录或在 Profile 中修正 |
| 删除沙箱返回 409 | 实例仍处于活跃状态 | 先停止，再删除 |
| 删除主机/配置返回 409 | 仍有活跃实例或工作流引用 | 先停止实例 / 解除工作流绑定 |
| 作业文件 `ENOENT` | 使用了旧版 runner（相对路径缺陷） | 更新到当前版本；`RUNNER_ROOT` 会解析为绝对路径 |
| 任务失败但本机执行正常 | 这通常是预期行为：绑定沙箱后不会回退 | 修复沙箱主机/配置后重跑 |

---

## 10. 清理与数据

- 实例进入终态后可在「沙箱实例」中删除；TTL 到期会被 runner 与控制面回收。
- `RUNNER_ROOT/sandboxes/<sandboxId>/` 保存 workspace 与运行目录，停止时删除；`RUNNER_ROOT/jobs/` 的作业文件在每次执行后删除。
- 删除主机前需先删除其活跃沙箱；删除配置前需解除工作流绑定。
- 沙箱实例记录会保留在 SQLite 中用于审计，可手动删除已停止的记录。
