# 贡献指南

感谢你愿意为 HeteroFleet 贡献代码、文档或问题反馈！请先阅读以下约定。

## 行为准则

参与本项目即表示你同意遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

## 如何贡献

### 报告问题

- 提交 Issue 前请先搜索是否已有相同问题。
- 使用 Bug Report / Feature Request 模板，尽量提供复现步骤、环境信息（OS、Docker 版本）、日志或截图。
- 安全问题请**不要**公开提交 Issue，按 [SECURITY.md](SECURITY.md) 的方式私下报告。

### 提交代码

1. Fork 仓库并基于 `main` 创建分支：`feat/xxx`、`fix/xxx`、`docs/xxx`。
2. 本地启动服务并完成自测（见下方「开发环境」）。
3. 提交信息建议遵循 [Conventional Commits](https://www.conventionalcommits.org/)：`feat: ...`、`fix: ...`、`docs: ...`、`refactor: ...`、`test: ...`。
4. 发起 Pull Request，说明改动内容、关联 Issue 与验证方式，并勾选 PR 模板中的检查项。

## 开发环境

前置条件：Docker + Docker Compose v2；本地语法检查需要 Python 3.11+ 与 Node.js 18+。

```bash
cd platform
docker compose up -d --build     # 启动 PostgreSQL 与 API
python smoke_test.py             # 端到端冒烟测试（34 项）
```

后端代码（`platform/app/`）与前端代码（`platform/web/`）通过 compose 以只读卷挂载进容器，修改后：

- 修改 Python 代码：`docker compose restart api`
- 修改前端代码：直接刷新浏览器（静态资源 `Cache-Control: no-store`）

## 代码规范

- **Python**：4 空格缩进，遵循 PEP 8，函数保持短小；SQL 统一写在 `platform/app/` 内，避免引入 PostgreSQL 专有语法以便后续迁移 openGauss。
- **JavaScript / CSS**：使用原生语法（不使用框架与构建工具），保持 ES2020 以下兼容写法；新样式请加命名空间前缀，避免污染全局。
- **接口**：新增控制面接口统一挂在 `/cp/*`，需要管理员权限的接口显式使用 `require_admin` 校验；对外协议变更需同步更新 `docs/API.md`。
- **数据**：表结构变更需同步修改 `platform/app/schema.sql` 与 `docs/ARCHITECTURE.md` 的数据模型说明。

## 提交前检查

```bash
python -m compileall platform/app platform/smoke_test.py
node --check platform/web/app.js platform/web/monitor.js
cd platform && python smoke_test.py
```

如果改动涉及前端交互，请附上关键页面截图或操作说明。

## 许可证

贡献的代码将按项目 [MIT License](LICENSE) 授权，提交 PR 即表示你同意该条款。
