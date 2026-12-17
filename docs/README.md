# Fated Tactical Game 文档索引

核对基线：v0.6.10（2026-12-17）

本文档描述当前仓库源码，不描述未来计划。代码入口以 `src/` 为准，构建产物由 `build.mjs` 生成到 `dist/`。

| 文档 | 内容 |
| --- | --- |
| [architecture.md](architecture.md) | 架构分层、入口、状态模型、事务、酒馆数据流和拆分后的模块边界 |
| [dsl.md](dsl.md) | Tactical VM 的 hooks、opcodes、selectors、stat mods、表达式和公式 |
| [status.md](status.md) | 9 个内核状态、战局自定义模板、实例结构、生命周期与战报投影 |
| [battle-types.md](battle-types.md) | `battle_init` 声明、开场选项、召唤、战斗类型与战意 |
| [尺度与格距规范](../specs/scale-and-grid.md) | 棋盘比例尺、距离换算、有效层级与对抗位格 |

## 当前规模

以下数字由当前源码直接统计：

- `src/core/vm-schema.js`：27 个 `vmHooks`、18 个 `vmOpcodes`（配合 `skill.timing` 三段式先制/预警调度与 `status.grantedAction` 状态派生动作，零新增 opcode）。
- `src/core/vm-carriers.js`：7 个控制槽位：`attack`、`action`、`move`、`cast`、`reaction`、`fly`、`teleport`。
- `src/presets/status-defaults.js`：`STATUSES` 有 9 个内核模板，其中只有 `suppressed` 是保留 ID；另有 4 个战术模板与 4 个物理模板。模板可供查找，不代表单位开场就带有这些状态。
- `src/core/combat.js` 是公共门面，当前实现位于 `combat-actions.js`；`src/tavern/converter.js` 聚合 `converter-parse.js`、`converter-effects.js`、`converter-unit.js`、`converter-patch.js`；`src/tavern/overlay.js` 聚合 AI、patch、sources、diagnostics-view、mount 与 preset-stripper。
- `src/core/formula.js` 提供安全表达式解析器，不使用 JavaScript `eval`。

## 运行与验证

```sh
node --test tests/extra_turn*_tests.mjs
npm test
npm run build
npm run test:e2e
node tests/e2e_scale_grid_chrome.mjs
```

`npm run test:l1` 运行标记为 L1 的快速核心测试；`npm run test:l2` 运行 L2 集成测试；`npm test` 通过 `tests/unit_tests.mjs` 运行全部活跃 L1/L2 测试，并执行活跃 `*_tests.mjs` 注册防漏检。L3 浏览器测试通过 `npm run test:e2e` 与 `npm run test:e2e:grid` 运行。Chrome 测试要求本机可启动 Chrome。

## 已删除的旧概念

当前运行时不再使用 `effect_schema.js`、`effects.js`、`effect-protocol.js`、`status_modifiers.js`，也不使用状态双轨字段 `modifiers`、`stackRule`、`tickTiming`、`expireInto`。历史迁移代码或测试若提到这些名称，只表示旧输入的诊断/迁移语义，不是现行运行时契约。
