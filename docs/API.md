# API 参考

服务默认监听 `http://localhost:8080`，接口分为两类：

- **控制面 `/cp/*`**：供控制台与运营人员使用，本地版本通过请求头 `X-Role: admin|user` 与 `X-User: <username>` 识别身份（生产应替换为 OIDC 会话）。
- **开放网关 `/v1/*`**：供外部业务系统调用，使用 OAuth2 `client_credentials` 获取 `Bearer` 令牌。

交互式文档：启动服务后访问 <http://localhost:8080/docs>（FastAPI Swagger UI）。

## 1. 控制面接口

### 1.1 基础与用户

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/cp/me` | 登录 | 当前身份信息 |
| GET | `/cp/users` | 管理员 | 用户列表（含部门、密级、角色） |

### 1.2 配额与超卖配置

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/cp/quotas` | 登录 | 卡型池配额、应用配额与占用汇总 |
| GET | `/cp/config/oversell-ratio` | 登录 | 查询超卖系数、预留比例等配置 |
| PUT | `/cp/config/oversell-ratio` | 管理员 | 修改超卖系数与预留比例（带取值校验） |

### 1.3 业务应用与凭证

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/cp/apps` | 登录 | 应用列表（普通用户仅见自己有权访问的应用） |
| POST | `/cp/apps` | 管理员 | 新建应用，返回 `app_key` / `app_secret`（Secret 仅本次明文返回） |
| PUT | `/cp/apps/{app_id}` | 管理员 | 更新应用信息 |
| POST | `/cp/apps/{app_id}/credentials/reset` | 管理员 | 重置应用密钥，旧密钥立即失效 |
| POST | `/cp/apps/{app_id}/disable` | 管理员 | 停用应用并回收配额，凭证即时失效；同时自动关闭该应用的待审批算力申请 |
| GET | `/cp/apps/{app_id}/quota` | 登录 | 应用在各卡型上的配额明细 |
| POST | `/cp/apps/{app_id}/quota-requests` | 登录 | 提交算力额度申请（上限、周期、峰值依据）；停用或归档应用返回 `409 APP_INACTIVE` |
| POST | `/cp/apps/{app_id}/quota/reclaim` | 管理员 | 发起分类回收（冻结 → 清理排队 → 排空 → 回收） |

### 1.4 审批

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/cp/approval/requests` | 管理员 | 待审批的算力额度申请与接入申请 |
| POST | `/cp/approval/requests/{req_id}/approve` | 管理员 | 通过额度申请（超额返回 `409 OVERSELL_EXCEEDED`；应用已停用返回 `409 APP_INACTIVE`） |
| POST | `/cp/approval/requests/{req_id}/reject` | 管理员 | 驳回额度申请 |
| GET | `/cp/app-applications` | 登录 | 外部系统接入申请列表 |
| POST | `/cp/app-applications` | 登录 | 提交外部系统接入申请 |
| POST | `/cp/app-applications/{req_id}/approve` | 管理员 | 通过接入申请并生成凭证 |
| POST | `/cp/app-applications/{req_id}/reject` | 管理员 | 驳回接入申请 |

### 1.5 任务与队列

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| POST | `/cp/tasks` | 登录 | 提交任务（类型、卡型、卡数、逻辑模型等） |
| GET | `/cp/tasks` | 登录 | 任务列表 |
| GET | `/cp/tasks/{task_id}` | 登录 | 任务详情 |
| POST | `/cp/tasks/{task_id}/cancel` | 登录 | 取消排队中或待调度的任务 |
| GET | `/cp/queues` | 管理员 | 应用内与全局队列视图 |

### 1.6 用量与审计

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/cp/usage` | 登录 | 用量明细（token、卡时） |
| GET | `/cp/usage/summary` | 登录 | 按用户 / 应用 / 任务类型 / 近 7 日汇总 |
| GET | `/cp/audit` | 管理员 | 审计日志 |

### 1.7 模型与路由

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/cp/models` | 登录 | 模型仓库列表 |
| POST | `/cp/models` | 管理员 | 登记模型 |
| POST | `/cp/models/{model_id}/deploy` | 管理员 | 部署模型（完成后自动接入路由） |
| POST | `/cp/models/{model_id}/stop` | 管理员 | 停止模型并从路由下线 |
| GET | `/cp/routes` | 登录 | 逻辑模型路由规则 |
| POST | `/cp/routes` | 管理员 | 新增路由规则（逻辑模型名唯一；校验候选后端存在性、优先级 1–99、权重 1–100、密级与任务类型） |
| PUT | `/cp/routes/{logical_model}` | 管理员 | 更新路由候选、优先级、权重与 fallback（与新增共用校验） |

### 1.8 硬件台账

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/cp/resources/nodes` | 登录 | 节点台账 |
| GET | `/cp/resources/devices` | 登录 | 设备台账 |
| GET | `/cp/resources/events` | 登录 | 资源处置事件 |
| POST | `/cp/resources/nodes/{node_name}/admit` | 管理员 | 纳管节点 |
| POST | `/cp/resources/nodes/{node_name}/cordon` | 管理员 | 节点维护（设备置 `maintenance`，从总量剔除并收敛在途任务） |
| POST | `/cp/resources/nodes/{node_name}/remove` | 管理员 | 下架节点（设备置 `retired`） |
| POST | `/cp/resources/nodes/{node_name}/relist` | 管理员 | 重新上架已下架节点（按实时库存仅恢复该节点真实存在的物理卡并重算配额） |
| POST | `/cp/resources/devices/{device_id}/isolate` | 管理员 | 隔离故障设备 |
| POST | `/cp/resources/devices/{device_id}/restore` | 管理员 | 设备回池 |
| POST | `/cp/resources/reconcile` | 管理员 | 手动触发一次 HAMi 对账 |

### 1.9 知识库与 Agent

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/cp/knowledge-bases` | 登录 | 知识库列表 |
| POST | `/cp/knowledge-bases/{kb_id}/documents` | 登录 | 上传文档（带密级标注） |
| POST | `/cp/knowledge-bases/{kb_id}/reindex` | 登录 | 触发索引重建 |
| GET | `/cp/agents` | 登录 | Agent 列表 |
| GET | `/cp/agents/{agent_id}` | 登录 | Agent 详情 |
| PUT | `/cp/agents/{agent_id}` | 登录 | 更新 Agent 的 prompt、工具与逻辑模型 |

### 1.10 资源池监控

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/cp/monitor/hami/{path}` | 登录 | 原样转发到 HAMi-WebUI 的 `/api/v1/{path}`（如 `nodes`、`devices`、`workloads`、`containers`、`overview/inventory`、`telemetry/trends`） |
| GET | `/cp/monitor/snapshot` | 登录 | 平台台账口径的监控快照（HAMi-WebUI 不可达时降级使用） |

## 2. 开放网关接口

### 2.1 获取访问令牌

```http
POST /v1/oauth/token
Content-Type: application/json

{
  "grant_type": "client_credentials",
  "client_id": "ak_xxx",
  "client_secret": "sk_xxx"
}
```

响应：

```json
{
  "access_token": "<token>",
  "token_type": "Bearer",
  "expires_in": 3600
}
```

令牌有效期 1 小时，内含应用身份、scope、密级与 IP 白名单约束。

### 2.2 模型与推理

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/models` | 列出当前应用可用的逻辑模型（符合密级与 scope 约束） |
| POST | `/v1/chat/completions` | OpenAI 兼容的对话补全接口（按 `model` 路由到物理后端） |
| POST | `/v1/embeddings` | OpenAI 兼容的向量化接口 |

调用示例：

```bash
curl -X POST http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model": "general-chat", "messages": [{"role": "user", "content": "你好"}]}'
```

> 说明：当前 `/v1/chat/completions` 与 `/v1/embeddings` 的路由、鉴权、密级校验与用量记录均为真实逻辑，模型响应为占位内容，接入真实推理服务后可替换。

## 3. 错误格式

控制面异常统一返回：

```json
{
  "detail": {
    "message": "人类可读的错误描述",
    "code": "MACHINE_READABLE_CODE"
  }
}
```

常见状态码：`400` 参数错误、`401` 未认证、`403` 无权限、`404` 资源不存在、`409` 业务冲突（如 `OVERSELL_EXCEEDED`）。
