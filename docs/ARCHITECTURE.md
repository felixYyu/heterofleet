# 架构说明

本文描述 HeteroFleet 的整体架构、核心数据模型与关键流程，便于二次开发与生产化改造。

## 1. 总览

```mermaid
flowchart TB
    subgraph Client["客户端"]
        WEB["控制台 SPA<br/>platform/web"]
        EXT["外部业务系统<br/>OAuth2 + OpenAI 兼容协议"]
    end

    subgraph Server["heterofleet-api"]
        direction TB
        CP["控制面 /cp/*"]
        GW["开放网关 /v1/*"]
        MON["监控代理 /cp/monitor/hami/*"]
        WK["worker 线程"]
        RC["reconcile 线程"]
    end

    DB[("PostgreSQL")]
    HW["HAMi-WebUI（可选）"]

    WEB --> CP
    WEB --> MON
    EXT --> GW
    CP --> DB
    GW --> DB
    WK --> DB
    RC --> DB
    RC -.-> HW
    MON -.-> HW
```

- 控制面与开放网关共享同一套数据模型：`app` / `app_quota` / `quota` / `task` / `task_queue` / `allocation` / `usage` / `audit`。
- `worker` 与 `reconcile` 是进程内后台线程，随 FastAPI lifespan 启停；多副本部署时应改为独立进程或加分布式锁。
- 控制台为单页应用，采用 hash 路由（`#/route`），所有数据经 `/cp/*` 实时获取，无本地构建依赖。

## 2. 模块划分

| 文件 | 职责 |
| --- | --- |
| `app/main.py` | 路由定义、请求校验、身份桩、静态资源托管、HAMi-WebUI 监控代理与反代 |
| `app/services.py` | 配额事务、任务创建与状态机、队列出队、worker tick、对账 tick、路由解析 |
| `app/db.py` | 连接管理、建表、演示种子数据 |
| `app/security.py` | 凭证生成与哈希、HMAC 令牌签发/校验、密级与 IP 白名单校验 |
| `app/schema.sql` | 全部表结构定义 |
| `web/app.js` | 控制台主应用：路由、页面渲染、交互逻辑 |
| `web/monitor.js` / `web/monitor.css` | 资源池监控四个页面与四类详情页（数据来自 `/cp/monitor/hami/*`） |

## 3. 数据模型

核心表（完整字段见 `platform/app/schema.sql`）：

- `users` / `dept`：用户、部门、密级（`公开` / `内部` / `秘密`）与角色（`admin` / `user`）。
- `gpu_node` / `gpu_device` / `resource_event`：硬件台账（节点状态 `active` / `maintenance` / `isolated` / `retired`，设备状态 `healthy` / `maintenance` / `isolated` / `retired`）与资源处置事件。
- `quota`：按卡型汇总的池配额，`total` 始终由 healthy 设备数派生，`used` / `locked` 为占用计数。
- `app` / `app_quota` / `app_credential`：业务应用、应用在卡型上的上限与常驻额度、访问凭证（仅存哈希）。
- `quota_request` / `app_access_request`：算力额度申请与外部系统接入申请（待审批工单）。
- `task` / `task_queue` / `allocation`：任务、排队记录与资源分配记录（含 Pod 名与资源配置 JSON）。
- `model` / `backend` / `route_rule`：模型仓库、物理推理后端与逻辑模型路由规则。
- `knowledge_base` / `kb_document` / `agent`：知识库、文档密级与 Agent 配置。
- `usage` / `audit` / `config`：用量明细、审计日志与系统配置（超卖系数、预留比例等）。

## 4. 关键流程

### 4.1 配额与超卖

- 每个卡型有一条 `quota` 记录：`total = healthy 设备数`，`used + locked` 为当前占用。
- 每个应用在每个卡型上有法定上限 `limit_total`、常驻额度 `reserved` 与当前占用 `used`。
- 审批额度申请时校验：

  ```text
  Σ(生效上限) ≤ 健康总量 × (1 − 预留比例%) × 超卖系数
  ```

  超出则返回 `409 OVERSELL_EXCEEDED`；超卖系数与预留比例由管理员在 `/cp/config/oversell-ratio` 维护。

### 4.2 任务状态机

```mermaid
stateDiagram-v2
    [*] --> SUBMITTED
    SUBMITTED --> PENDING: 进入队列
    PENDING --> QUOTA_LOCKED: worker 锁定额度
    QUOTA_LOCKED --> PROVISIONING: 下发资源
    PROVISIONING --> ACTIVE: 启动完成
    ACTIVE --> RELEASED: 正常结束
    ACTIVE --> INTERRUPTED: 资源异常/抢占
    PENDING --> CANCELLED: 用户取消
    SUBMITTED --> CANCELLED
    QUOTA_LOCKED --> FAILED: 下发失败
    PROVISIONING --> FAILED
    ACTIVE --> EXPIRED: 到期回收
```

- 排队中的任务保持 `PENDING`，同时在 `task_queue` 中有一行 `WAITING` 记录，按 FIFO 出队。
- 任务结束时写入 `usage`（prompt/completion/total token 与 gpu_seconds），不参与计价。

### 4.3 回收

- 管理员对应用发起回收：冻结 → 清理该应用的排队任务 → 排空在途任务 → 到期回收额度。
- 知识库类应用可保留 `reserved` 常驻额度，其余额度回到卡型池。

### 4.4 开放网关

```text
POST /v1/oauth/token  (grant_type=client_credentials, client_id=app_key, client_secret=app_secret)
  → access_token（HMAC 签名，含应用、scope、密级、IP 白名单，有效期 1 小时）

POST /v1/chat/completions / POST /v1/embeddings
  → 校验 token、scope、密级、来源 IP
  → 按 logical_model 查询 route_rule，过滤密级不匹配 / 不健康后端，按优先级与权重选择
  → 记录 usage，返回 OpenAI 兼容响应
```

### 4.5 硬件对账

- `reconcile_tick` 拉取 HAMi-WebUI 的 `/api/v1/overview/inventory`，与本地 `gpu_node` / `gpu_device` 比对：
  - 发现未纳管节点 → 记为 `pending`（不自动纳管）；
  - 已纳管节点/设备失联 → 置 `isolated` / `offline` 并收敛在途任务；
  - HAMi-WebUI 不可达时静默跳过，不影响控制面。

### 4.6 资源池监控

- 四个列表页：集群概览、节点管理、算力管理、工作负载；四类详情页：节点、加速卡、工作负载组（拓扑/成员）、容器。
- 数据统一经 `/cp/monitor/hami/{path}` 代理到 HAMi-WebUI 的 `/api/v1/{path}`，并复用平台登录态；
- 前端在 `monitor.js` 中实现环形图、Top5、趋势图、状态计数、筛选/排序/分页与列设置，样式隔离在 `hu-*` 命名空间内。

## 5. 生产化建议

1. 接入真实 OIDC，移除 `X-Role` / `X-User` 身份桩。
2. 将 `worker_tick` 的 `PROVISIONING` 段替换为提交 HAMi/Kubernetes Pod 并监听状态回写。
3. 用真实推理网关（如 vLLM / LiteLLM）替换 `/v1/*` 的占位响应，并把外部调用消耗纳入应用配额。
4. 数据库切换为 openGauss，并启用连接池与迁移脚本管理。
5. 进程内后台线程改为独立 worker 部署，配合健康检查与指标暴露。
