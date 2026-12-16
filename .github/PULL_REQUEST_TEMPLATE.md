## 改动内容

<!-- 说明这个 PR 做了什么、为什么这样改。关联 Issue：Closes #123 -->

## 改动类型

- [ ] 新功能（feat）
- [ ] 问题修复（fix）
- [ ] 文档更新（docs）
- [ ] 重构 / 代码质量（refactor）
- [ ] 测试 / CI（test / ci）

## 验证方式

<!-- 说明如何验证改动，例如执行的命令、测试结果或截图 -->

## 检查项

- [ ] 已阅读并遵守 [CONTRIBUTING.md](../CONTRIBUTING.md)
- [ ] `python -m compileall platform/app platform/smoke_test.py` 通过
- [ ] `node --check platform/web/app.js platform/web/monitor.js` 通过
- [ ] 如涉及后端行为变更，已运行 `python smoke_test.py` 并通过
- [ ] 如涉及接口变更，已同步更新 `docs/API.md`；如涉及表结构变更，已更新 `docs/ARCHITECTURE.md`
- [ ] 未在代码或提交中泄露任何密钥、内网地址或受保护的品牌标识
