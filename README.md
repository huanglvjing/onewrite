# OneWrite (`@onewrite/*`)

零运行时第三方依赖的 TypeScript **写操作工作单元托管壳**与**前端实体/字段草稿调和套件**。

完整五卷架构与工程规范详见 [`./docs/README.md`](./docs/README.md)。

## 核心包矩阵（v1）

| 包名 | 层级 | 说明 |
| :--- | :--- | :--- |
| `@onewrite/reconciler` | 读侧内核 | 零依赖前端实体级串行协调器、E1～E12 草稿状态机、享元池与单调读水位追踪器 |
| `@onewrite/react` | 读侧视图 | React 18/19 `useSyncExternalStore` 绑定与跨浏览器（Chromium / WebKit）IME 输入封装 |
| `@onewrite/core` | 写侧内核 | 同步事务工作单元受控执行壳、4×4 闭合净折叠账本、四阶段同事务规则与提交后双通道规则 |
| `@onewrite/sqlite` | 写侧驱动 | 零依赖兼容 `node:sqlite`、`better-sqlite3`、`bun:sqlite` 的同步驱动与持久化幂等存储 |
| `@onewrite/testing` | 测试对账 | 虚拟时钟、`onBeforeCommit` + `TEMP TRIGGER` 新旧行物理对账器、目录契约校验与 ESLint 边界规则 |

## 常用开发与验证命令

```bash
pnpm check:dev      # 日常迭代检查：构建 + TS 严格类型检查 (含 types.test-d.ts) + 分层防环 Lint + 全量测试
pnpm check:release  # 封版准入检查：全套构建 + knip 死代码清零 + 严格环境/常量隔离 Lint + 覆盖率 + publint/attw + 包体积校验
pnpm bench          # 运行写侧工作单元与账本性能基准
pnpm --filter @onewrite-examples/virtual-grid-board dev  # 启动 Stage 0 虚拟表格浏览器交互验证台
```
