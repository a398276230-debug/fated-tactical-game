# 测试治理

## 分层

- **L1**：核心 VM、DSL、战斗协议、空间和纯逻辑不变量；不依赖浏览器或外部大文件，适合快速回归。
- **L2**：酒馆适配器、版本检查、AI、长对局、归一化和集成边界。
- **L3**：浏览器端 E2E；`e2e_chrome.mjs` 与 `e2e_scale_grid_chrome.mjs` 单独运行。

每个活跃测试模块第一行必须声明 `// @tier L1|L2|L3`。`tests/unit_tests.mjs` 注册全部 L1/L2 模块，并在测试中扫描 `tests/*_tests.mjs` 防止遗漏；归档目录不参与扫描。

```sh
npm run test:l1       # L1 快速核心回归
npm run test:l2       # L2 集成回归
npm test              # L1 + L2，含统一入口孤儿检查
npm run test:e2e      # 主 Chrome E2E
npm run test:e2e:grid # 缩放/网格 Chrome E2E
```

## 归档机制

已被当前实现替代、且其唯一覆盖已由活跃测试保留的测试，移入 `tests/archive/`，并在归档说明中记录原文件、替代测试和原因。未完成覆盖核查不得归档；归档文件不得被统一入口加载。

## AI 测试红线

- 不硬编码版本字面量；使用 `tests/_helpers/versions.mjs` 的权威/fixture 版本。
- 不用魔法数字、文档数字正则或源码行数限制作为架构契约。
- 不读取 `src/*.js` 源码文本后用正则代替真实 API/行为测试。
- 不匹配完整 HTML、纯样式 CSS 类名或易变业务长文案；优先断言语义字段、事件和状态结构。
- 同一语义不得反复新开碎片测试文件；先扩展现有模块。
- 临时探针只能写入 `roming/test-governance-cleanup/`。
