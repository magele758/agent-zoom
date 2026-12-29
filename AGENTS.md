# agent-chatroom (OPC OS) 仓库协作与默认交付规范

## 默认分支、提交与 PR 合并行为
- 在本仓库完成代码或配置改动，**一律基于特性/修复分支开发（禁止直接 `git push origin main`）**；通过必要验证（`npm run typecheck`、相关单测，如涉及前端或构建还需 `npm run build`）确认无问题后，**默认按功能拆分提交（Conventional Commits + 中文说明）、推送分支、创建指向 `main` 的 PR，并在无阻塞检查时直接合并（支持分支保护时开启 `auto-merge`，否则确认检查通过后直接 squash merge 并删除远端分支）再同步本地 `main`**，无需反复询问是否合并（除非用户本次显式要求暂不提交/暂不合并）。
- 精确 `git add` 本次涉及的文件，**严禁**使用 `git add .` 把无关脏改动或本地运行时文件混入提交。
- **严禁提交密钥与本地运行态文件**（例如 `data/zoom-local/service.env`、Webhook Token、数据库文件等）；禁止 `git push --force` 或覆盖远端历史。
- 在 Herdr Flow 并行 `shared` 隔离下，子 Worker 仍须遵守隔离规则（禁止执行 `git add` / `git commit` / `git push` / `git stash`），由主控在全量验收通过后统一建分支提交、开 PR 合并并同步 `main`。
