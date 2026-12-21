# HeteroFleet

**AI 异构算力管理平台** —— 面向 HAMi 算力虚拟化层的多租户 AI 算力管控与运营控制台。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Python](https://img.shields.io/badge/Python-3.11+-3776AB.svg)](https://www.python.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.110+-009688.svg)](https://fastapi.tiangolo.com/)

HeteroFleet 在 Kubernetes + HAMi（异构算力虚拟化）之上提供一层可运营的多租户控制面：把「算力申请 → 审批 → 配额（含超卖治理）→ 任务排队与调度 → 用量计量」串成闭环，并内置模型管理、OpenAI 兼容开放 API、资源池监控与审计能力。控制台为原生 JavaScript 单页应用，无需前端构建链，一条 `docker compose up` 即可在本地跑起来。

> 英文简介：HeteroFleet is a multi-tenant AI compute governance platform built on top of Kubernetes + HAMi. It covers quota & oversubscription governance, request/approval workflows, task queue & state machine, model routing, an OpenAI-compatible gateway, and an operations console — shipped as a FastAPI service plus a dependency-free vanilla-JS frontend.

## 特性

- **两级配额治理**：应用配额（上限 / 常驻 / 占用 / 有效期）+ 卡型池配额（总量 / 已用 / 锁定），任务执行时同事务 `FOR UPDATE` 双重校验，天然防超卖；停用应用不可申请算力、不可新建任务，审批与在途申请同步拦截。
- **算力申请与审批**：四维申请（应用 / 卡型 / 额度 / 周期）、密级约束（高密级任务仅允许国产卡）、峰值依据留痕；审批校验 `Σ 生效上限 ≤ 健康总量 × (1 − 预留%) × 超卖系数`，超额返回 `409 OVERSELL_EXCEEDED`。
- **分类回收**：冻结 → 清理排队 → 排空在途 → 到期回收，知识库等常驻型应用可保留常驻额度，回收由后台 worker 自动收敛。
- **任务队列与状态机**：应用内 / 全局 FIFO 持久化队列；任务状态严格流转（`SUBMITTED → PENDING → QUOTA_LOCKED → PROVISIONING → ACTIVE → RELEASED / CANCELLED / FAILED / INTERRUPTED / EXPIRED`）。
- **应用凭证与开放 API**：`ak_` / `sk_` 凭证仅存 SHA-256 哈希、明文只返回一次；`OAuth2 client_credentials` 换取 1 小时令牌；`/v1/chat/completions`、`/v1/embeddings`、`/v1/models` 兼容 OpenAI 协议，并强制 scope / 密级 / IP 白名单校验。
- **模型管理与路由**：仓库登记 → 部署 → 接入路由 → 停止下线；逻辑模型到物理后端的候选、优先级、权重与 fallback 支持新增与结构化表单编辑，统一校验模型名、后端、优先级、权重与密级。
- **硬件台账与对账**：节点纳入 / 回池 / 维护 / 下架，设备隔离 / 恢复，全部留痕；启动后定时与 HAMi-WebUI inventory 对账，失联设备自动隔离并收敛在途任务。
- **资源池监控**：集群概览、节点管理、算力管理、工作负载四个页面 + 节点 / 加速卡 / 工作负载 / 容器四类详情页，采用平台原生渲染（非 iframe），覆盖图表联动、筛选、排序、分页、列设置与时间范围切换；模拟卡在缺少 exporter 时自动合成基线遥测与趋势曲线，接入真实数据后自动优先展示真实值。
- **用量与审计**：任务结束与网关调用写入 `usage`（token + 卡时），按用户 / 应用 / 任务类型汇总；关键操作全量写入 `audit`。
- **零构建前端**：`platform/web/` 下为原生 JS + CSS，修改后刷新即生效。

## 架构

```mermaid
flowchart LR
    subgraph Browser["浏览器"]
        UI["控制台 SPA<br/>platform/web (原生 JS)"]
    end

    subgraph API["heterofleet-api (FastAPI)"]
        CP["/cp/* 控制面接口<br/>X-Role / X-User 本地身份桩"]
        GW["/v1/* 开放 API<br/>OAuth2 → OpenAI 兼容"]
        WK["后台线程：worker + reconcile"]
        PX["/cp/monitor/hami/* 监控代理"]
    end

    DB[("PostgreSQL<br/>配额 / 队列 / 台账 / 用量 / 审计")]
    HAMI["HAMi-WebUI<br/>/api/v1/*（可选）"]

    UI -->|"/cp/* 与 /v1/*"| CP
    UI --> GW
    CP --> DB
    GW --> DB
    WK --> DB
    WK -.->|"inventory 对账"| HAMI
    PX -.->|"转发 /api/v1"| HAMI
    UI --> PX
```

- **控制面**：`platform/app/main.py` 暴露 `/cp/*`（运营控制台）与 `/v1/*`（对外 OpenAI 兼容网关），并托管 `platform/web/` 静态资源。
- **后台线程**：`worker` 按 `WORKER_INTERVAL` 推进任务状态机与队列出队；`reconcile` 按 `RECONCILE_INTERVAL` 拉取 HAMi-WebUI inventory 对账（不可达时静默跳过）。
- **数据库**：PostgreSQL 17 承载，SQL 收敛在 `platform/app/` 内，设计上兼容 openGauss。
- **HAMi 集成（可选）**：`WEBUI_INTERNAL_URL` 指向 HAMi-WebUI 后，监控页通过 `/cp/monitor/hami/{path}` 获取实时数据；未接入时控制面核心功能不受影响。

更详细的设计说明见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，接口清单见 [docs/API.md](docs/API.md)。

## 快速开始

前置条件：Docker 与 Docker Compose v2。

```bash
git clone https://github.com/felixYyu/heterofleet.git
cd heterofleet/platform

docker compose up -d --build     # 首次构建约 1–2 分钟，数据库健康后 API 自动启动
docker compose ps
```

启动后访问：

| 入口 | 地址 |
| --- | --- |
| 控制台 | <http://localhost:8080/> |
| 管理员视图 | <http://localhost:8080/?as=admin#/pool-quota> |
| 资源池监控 | <http://localhost:8080/?as=admin#/monitor/overview> |
| 接口文档（Swagger UI） | <http://localhost:8080/docs> |

演示身份（本地身份桩，右上角可切换，也可通过 `?as=zhangwei` 指定）：`张伟` / `李娜` / `王强`（普通用户）、`admin`（平台管理员）。

常用命令：

```bash
docker compose ps                                # 查看容器状态
docker logs -f heterofleet-api                   # 查看控制面与 worker 日志
docker compose down                              # 停止（保留数据卷）
docker compose down -v && docker compose up -d   # 清空数据并重置为演示种子数据
python smoke_test.py                             # 端到端冒烟测试（34 项，需初始种子数据）
```

> 冒烟测试会修改配额与审批状态，建议在 `docker compose down -v` 重置后的干净数据上运行。

## 配置项

`platform/docker-compose.yml` 中已给出本地默认值，生产部署请通过环境变量覆盖：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DATABASE_URL` | `postgresql://heterofleet:heterofleet@db:5432/heterofleet` | PostgreSQL 连接串 |
| `TOKEN_SECRET` | `heterofleet-local-dev-secret-change-me` | 凭证哈希与访问令牌签名密钥，**生产必须替换** |
| `WEBUI_INTERNAL_URL` | `http://host.docker.internal:3000` | HAMi-WebUI 地址；对账与监控代理使用 |
| `WORKER_INTERVAL` | `2` | worker 轮询间隔（秒） |
| `RECONCILE_INTERVAL` | `60` | HAMi 对账间隔（秒） |
| `SIM_INFER_SECONDS` 等 | `15` / `18` / `22` / `40` | 模拟任务执行时长（推理 / 知识库 / Agent / 训练，单位秒），仅演示模式生效 |

## 项目结构

```text
heterofleet/
├── platform/
│   ├── app/
│   │   ├── main.py        # FastAPI 应用：/cp 控制面、/v1 网关、监控代理与静态资源
│   │   ├── services.py    # 配额事务、排队、状态机、对账、路由解析
│   │   ├── db.py          # 数据库连接与演示种子数据
│   │   ├── security.py    # 凭证哈希、HMAC 令牌、密级与 IP 白名单
│   │   └── schema.sql     # 全部表结构
│   ├── web/               # 原生 JS 控制台（index.html / app.js / monitor.js + CSS）
│   ├── Dockerfile
│   ├── docker-compose.yml
│   ├── requirements.txt
│   └── smoke_test.py      # 端到端冒烟测试
├── docs/
│   ├── ARCHITECTURE.md    # 架构、数据模型、状态机与设计边界
│   └── API.md             # 控制面与开放 API 清单
├── .github/               # Issue / PR 模板与 CI
├── CONTRIBUTING.md
├── CODE_OF_CONDUCT.md
├── SECURITY.md
├── CHANGELOG.md
└── LICENSE
```

## 设计说明与边界

本项目定位为**可本地运行的参考实现**，以下部分在演示模式下为受控模拟，接入生产需替换：

1. **身份认证**：本地通过 `X-Role` / `X-User` 请求头模拟 OIDC 会话，所有管理员接口在服务端强制校验角色；生产环境请接入真实 OIDC 并移除该身份桩。
2. **任务下发**：演示模式下 worker 按状态机推进并写入 `allocation`，不创建真实 Kubernetes Pod；接入真实集群时，只需把 `worker_tick` 中 `PROVISIONING` 段替换为提交 HAMi Pod 并回写状态。
3. **模型推理与部署**：`/v1/chat/completions`、`/v1/embeddings` 的路由解析、密级 / scope 校验、token 估算与用量入账为真实逻辑，模型响应为占位内容；模型「部署」为控制面状态模拟。
4. **知识库与 Agent**：提供知识库、文档密级标注、索引重建与 Agent 配置管理，未内置检索与 Agent 运行时。
5. **数据库**：本地使用 PostgreSQL 17，SQL 未使用 PG 专有特性之外的依赖，可替换 DSN 迁移至 openGauss。

## 开发与测试

```bash
# 语法检查（Python / JavaScript）
python -m compileall platform/app platform/smoke_test.py
node --check platform/web/app.js platform/web/monitor.js

# 端到端冒烟测试（需先启动服务）
cd platform && python smoke_test.py
```

前端代码位于 `platform/web/`，由后端以 `Cache-Control: no-store` 提供，修改文件后刷新浏览器即可生效。提交代码前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 参与贡献

欢迎通过 Issue 反馈问题、通过 Pull Request 贡献代码。提交流程与规范见 [CONTRIBUTING.md](CONTRIBUTING.md)，社区行为准则见 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

## 安全

请不要在公开 Issue 中披露安全问题，报告方式见 [SECURITY.md](SECURITY.md)。

## 第三方组件

- [HAMi](https://github.com/Project-HAMi/HAMi) / [HAMi-WebUI](https://github.com/Project-HAMi/HAMi-WebUI)：异构算力虚拟化与监控数据源（作为可选的外部依赖接入，不随本仓库分发）。

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
