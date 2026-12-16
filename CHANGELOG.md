# 更新日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.0.0] - 2026-12-16

首个公开开源版本。

### 新增

- **控制面**：FastAPI 服务，提供算力申请与审批、两级配额治理（含超卖系数与预留比例校验）、分类回收、任务队列与状态机、硬件台账与故障处置、模型管理与路由规则、知识库与 Agent 配置、用量与审计等接口。
- **开放 API**：OAuth2 `client_credentials` 令牌签发，OpenAI 兼容的 `/v1/models`、`/v1/chat/completions`、`/v1/embeddings`，支持 scope、密级与 IP 白名单校验。
- **控制台**：原生 JavaScript 单页应用（无构建依赖），覆盖算力申请、审批管理、资源池监控、配额视图、模型管理、任务、知识库与 Agent、用户与部门、审计等页面。
- **资源池监控**：集群概览、节点管理、算力管理、工作负载四个列表页与节点、加速卡、工作负载组、容器四类详情页；支持图表联动、筛选、排序、分页、列设置与时间范围切换。
- **HAMi 集成**：`/cp/monitor/hami/*` 监控数据代理与 inventory 对账，HAMi-WebUI 不可达时自动降级。
- **工程化**：`docker compose` 一键启动、端到端冒烟测试（34 项）、GitHub Actions CI、Issue/PR 模板、MIT 许可证及社区文档。

### 已知边界

- 本地身份桩（`X-Role` / `X-User`）仅用于演示，生产需接入真实 OIDC。
- 任务下发、模型推理响应与模型部署为演示模拟，接入真实集群与推理服务后可替换。

[1.0.0]: https://github.com/felixYyu/heterofleet/releases/tag/v1.0.0
