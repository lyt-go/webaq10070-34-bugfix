# 构建溯源审查台

登记构建产物溯源，核对编译版本中的依赖列表与签名摘要。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 构建产物 | `artifact` | 构建产物 | 产物路径、编译版本、签名摘要 |
| 依赖清单 | `dep` | 依赖清单 | 包名、安装版本、许可类型 |
| 锁定文件 | `lock` | 锁定文件 | 文件路径、锁定算法、锁定版本 |
| 许可证审计 | `license` | 许可证审计 | 许可名称、使用范围、合规判定 |
| 漏洞记录 | `vuln` | 漏洞记录 | 漏洞编号、受影响包、严重等级 |
| 补丁管理 | `patch` | 补丁管理 | 补丁编号、目标版本、应用时刻 |
| 构建配置 | `config` | 构建配置 | 配置键、配置值、生效环境 |
| 流水线记录 | `pipeline` | 流水线记录 | 运行编号、触发人、执行时长 |
| 签名验证 | `sign` | 签名验证 | 签名对象、签名算法、验证结果 |
| 环境变量 | `env_var` | 环境变量 | 变量键、脱敏值、注入方式 |
| 镜像层 | `docker` | 镜像层 | 层摘要、创建指令、层体积 |
| 构建缓存 | `cache2` | 构建缓存 | 缓存键、命中次数、失效规则 |
| 回滚记录 | `rollback` | 回滚记录 | 回滚版本、原版本号、回滚原因 |
| 构建标签 | `tag` | 构建标签 | 标签名称、绑定提交、创建时刻 |
| 构建监控 | `monitor` | 构建监控 | 监控项、阈值、当前值 |
| 审计日志 | `audit` | 审计日志 | 操作人、操作名称、操作时刻 |
| 密钥扫描 | `secrets` | 密钥扫描 | 扫描对象、命中规则、处理方式 |
| 部署验证 | `deploy` | 部署验证 | 部署环境、验证脚本、通过标记 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `build-trace-desk:entries` 这一项，或调用 `resetModule(模块)`。

## 异常恢复（旧浏览器数据 / 资料暂时不可读）

数据层 `src/data/local-store.ts` 对旧数据与损坏数据做了分级处理，**损坏的原始数据绝不会被示例数据直接覆盖**：

- `build-trace-desk:entries` 仍是唯一主数据键，格式保持 `Record<模块key, 记录[]>` 兼容；
  只有该键完全不存在（全新工作台）时才播种示例。
- 主 JSON 整体损坏或某个模块槽位不是记录数组时，该模块标记为「资料暂时不可读」，
  其它模块照常读取与办理；损坏原文（或坏槽位）幂等隔离到
  `build-trace-desk:quarantine`，并尝试按模块键从原文抢救完整记录。
- 每次写入前，若当前主数据整体结构健康，会把上一份正常文档快照到
  `build-trace-desk:backup`（写入前自动备份，带 `savedAt`）；同时会扫描浏览器中
  其它疑似备份键，也支持在恢复面板导入 JSON 备份文件。
- 工作台页面在模块不可读时自动出现「数据恢复与逐条核对」面板，页头另有
  「数据恢复核对」按钮可随时打开；面板按记录给出 **已恢复 / 一致 / 仍需复核** 结论，
  并提示备份是否早于其它窗口的最新确认（确认时刻记录在 `build-trace-desk:meta`，
  恢复标记在 `build-trace-desk:recovery-marks`）。
- 恢复采用冲突安全合并：以 localStorage 最新文档为基底、按模块作用域写回，
  默认保留当前较新记录；另一个窗口同期成功的确认（如构建配置）不会被旧备份或示例
  数据覆盖。全部恢复与核对都在页内完成（SPA 导航 + storage 事件原地刷新），
  不需要整页重载或重新拉取脚本。
- 不可读模块的表格显示恢复空态与提示，不会渲染成「暂无数据，可先登记」的真实空表，
  避免把未恢复项目误当空表要求重新登记。

## 本地验证

```bash
cd frontend
npm run typecheck   # vue-tsc 严格类型检查
npm run build       # 类型检查 + 生产构建（含 / 与 /desk.html 两个入口）
```
