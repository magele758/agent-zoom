# agent-chatroom (OPC OS) 仓库协作与默认交付规范

## 默认提交与推送行为
- 在本仓库完成代码或配置改动，并通过必要验证（`npm run typecheck`、相关单测，如涉及前端或构建还需 `npm run build`）确认无问题后，**默认按功能拆分提交（Conventional Commits + 中文说明）并直接 `git push origin main`**，无需再停下来询问是否提交或推送（除非用户本次显式要求暂不提交/暂不推送）。
- 精确 `git add` 本次涉及的文件，**严禁**使用 `git add .` 把无关脏改动或本地运行时文件混入提交。
- **严禁提交密钥与本地运行态文件**（例如 `data/zoom-local/service.env`、Webhook Token、数据库文件等）；禁止 `git push --force` 或覆盖远端历史。
- 在 Herdr Flow 并行 `shared` 隔离下，子 Worker 仍须遵守隔离规则（禁止执行 `git add` / `git commit` / `git push` / `git stash`），由主控在全量验收通过后统一按功能提交并推送。
