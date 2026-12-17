# 架构与模块边界

核对基线：v0.6.10（2026-12-17）

## 1. 入口和产物

| 产物 | 源入口 | 格式 |
| --- | --- | --- |
| `dist/index.mjs` | `src/index.js` | ESM |
| `dist/index.iife.js` | `src/index.js` | IIFE，全局 `FatedTactical` |
| `dist/tavern.mjs` | `src/tavern/main.js` | ESM |
| `dist/tavern.iife.js` | `src/tavern/main.js` | IIFE，全局 `FatedTacticalTavern` |

`build.mjs` 使用 esbuild、`target: es2022`、bundle 输出四个追踪产物。源码测试直接运行 Node ESM，不依赖 dist。

## 2. 分层

- `src/core/`：纯战术规则、VM schema/runtime、空间、随机数、战斗流程；`util.js` 是零依赖工具叶子，`status-application.js` 统一状态施加；不依赖 API、酒馆或 DOM。
- `src/api/`：状态校验、命令事务、快照、战报文本投影。
- `src/presets/`：场景、装备、技能和内置 VM 状态模板。
- `src/tavern/`：MVU/char_info/battle_init 摄取、辅助 AI、标准化、overlay 和宿主桥。
- `src/ui/`：棋盘和独立页面 UI。

依赖方向为 core → presets 的数据读取；api 调用 core；tavern 调用 core/api；UI 调用 core/api。核心模块不反向引用 tavern 或 UI。

## 3. 三个稳定门面

### Combat

`src/core/combat.js` 是公共 barrel facade，当前完整实现位于 `src/core/combat-actions.js`。四个历史空壳 combat 子模块已删除；`combat-actions.js` 与 `vm-runtime.js` 仍有待后续解耦的跨层入口，当前不宣称核心层完全无环。职责入口如下：

- `combat-actions.js`：状态、修饰、几何预览、回合推进和动作执行的当前统一实现节点。

对外导出从 `combat.js` 查起；内部也有直连实现的依赖，例如 `vm-commit.js` 从 `combat-actions.js` 取移动预算与元素冲量。拆分时须同时核对两类调用者。

#### 先攻与额外回合

`state.order` 保持单位 ID 唯一（同类聚合集群以单单位 `unit.cluster` 承载兵力棘轮与 3/2/1 齐射；`skill.timing` 三段式先制/后制包络通过回合初先制宣告窗/`pendingPreempt`、`state.initiativeScores` + `state.telegraphs` 在 `-40` 等精确先攻刻度的 `flushDueTelegraphs` 插播及 `unit.precommittedSlots` 槽位守恒实现，绝不向 `state.order` 塞入虚拟技能节点），`state.turn` 留在常规先攻下标。大轮内 `initiativeFlat` 发生增减时，`refreshInitiativeOrder(state, { midRound: true })` 仅重排本轮尚未完成常规回合的尾段（及 `sharedTurn` 窗口内未结束成员），冻结已行动前缀不白嫖二动。`turn-routing.js` 的 `activeTurnOwnerId(state)` 优先读取 `state.vm.activeExtraTurn.unitId`，`currentUnit(state)`、预览、API、战术 AI 和 Battle AI 都按该宿主路由。`linkedTurnMembers(state, ownerId)` 返回本阶段可连携的成员。`solo:true` 时返回空数组。外部 AI 收到 `turnUnitId`、`turnSerial`、`extraTurn`、`solo`，单位视图含 `ap`、`apMax`、`used`、`turnQuota`。

`vm-commit.js` 只负责 `grant_turn` 入队。`extraTurnQueue` 中每张票包含 `id`、`unitId`、`sourceId`、`timing`、`solo`、`grantedRound`、`grantedSerial`。`combat-actions.js` 在结算边界取票，`extraTurnCounts` 在开票执行时加一，换轮清空。死亡或逃离者的待执行票被清除，胜负已定直接终止。轮末钩子自身发票时由 `roundEndDispatched` 防止重复派发。`extra_turn_queued` 与 `turn` 分别记录授予和实际开始。

`vm.turnSerial` 自 1 起逐回合递增。共享窗口用 `sharedTurn.serials` 保留各宿主原序号，`currentTurnSerial(state)` 返回当前成员实际序号。额外回合开始前，窗口移到 `suspendedSharedTurn`，`savedBudgets` 仅保存即将被重置的未结束成员预算。恢复时保留实际位置、血量、状态和大轮限次。`ruleTurns` 用 `sharedCounts` 保留被打断阶段的每回合限次。

快照仍为 v11。票据、挂起预算、规则戳、状态施加序号、`tape[].turnSerial` 与 `pendingAsk` 随 JSON 保存。恢复时从 `origin` 重放事务并核对 `state`。旧版缺省普通配额和序号可由重放补全，已有票据或序号不允许被篡改。`answer` 继续原阶段，不重复开回合。

### Converter

`src/tavern/converter.js` 是数据摄取门面，核心编排位于 `converter-unit.js`：

- `converter-parse.js`：YAML、battle_init、char_info、MVU、统计与警告 scope。
- `converter-effects.js`：叙事效果到 VM rule/mod 的转换。
- `converter-patch.js`：战报到 MVU JSON Patch 的转换；友方非召唤单位的独立背包消耗按来源路径回写，数量归零时移除物品节点。

MVU 技能显式声明的 `vars` 随 `rules` 和 `mods` 写入技能模板。非法变量表产生该技能路径的警告。运行时 `skill.vars` 在模板初值上叠加 `state.vm.skillVars` 中按持有者和技能 ID 隔离的写入。

MVU 是数值、装备、技能和友方背包的权威；battle_init 只负责站位、朝向、阵营和场景特征。按单位名/角色合并，重复来源只产生一个单位。蓝方非召唤角色可使用自己的消耗品，敌方、召唤物和 AI 受控单位不开放道具入口。跨历史楼层写回按数量净差量合并，战报 API 另投影 `consumables` 结算，不让主角背包代替队友背包。

### Tavern overlay

`src/tavern/overlay.js` 是宿主挂载门面，浏览器实现按职责拆在以下模块：

- `overlay-ai.js`：请求、流式响应、JSON/JSON Patch 解析。
- `overlay-patch.js`：战局 patch 应用、标准化分区和聊天 patch。
- `overlay-sources.js`：宿主消息读取、开场来源组装与配置。
- `mvu-utils.js`：零依赖的数据工具，集中处理克隆、深合并、JSON Pointer 解码与 patch 回放；战局校验使用严格模式，拒绝不存在的中间路径。
- `overlay-diagnostics-view.js`：来源包和诊断导出。
- `overlay-mount.js`：宿主挂载与 DOM 编排；`overlay-storage.js` 处理战场存储清理、来源持久化形状与容量诊断。
- `preset-stripper.js`：酒馆预设过滤，由 `overlay.js` 再导出。标准化补丁的验收与修复入口在 `normalization-commit.js`。生产标准化只接收一个闭合的 `<std_audit>` 块和一个 JSON 信封；先试算并逐条核对，再持久化通过校验的补丁与处置；无变化的操作不持久化。只将尚未核销的警告送修，最多一次，返修以已落盘状态为基线。仍有错误或漏答时报告未完成，不撤销已落盘的合法结果。聊天工作台不使用这套严格信封。

`opening-source` 缓存该入口楼层的开场来源，不代表玩家已开打。战场时间优先取该楼原消息中最后一个可解析的 `<tp>`；否则从角色和装备共用的同楼 MVU `stat_data.世界.时间` 兜底。不借用后续楼层时间。只读摄取优先直接使用已有变量；宿主读出的值仅在有明确变量修订号时跨扫描复用，每宿主最多 64 项。写回校验始终新鲜读取。请求刷新来源且尚无战斗进度时，可重读该楼 MVU；已有进度时，普通重开续接棋盘，不用后续跑文的血蓝覆盖存档。手动重新水合可重建开场；若已有 `mvu-pre-writeback` 保护标记，仍优先用缓存的开场来源，避免把战后数值当成战前值。

拆分不改变既有元素 `id`、`class`、`data-*` 选择器、宿主事件总线事件名或入口正则。

## 4. 战局状态与事务

`state` 的核心表包括 `units`、`items`、`equipment`、`skills`、`statusTemplates`、`zones`、`covers`、`interactives`、`grid`、`logs`、`order`、`round`、`turn` 和 `rng`。状态通过 `validateState` 校验；VM 状态实例使用 `templateId`、`ownerId`、`sourceId`、`vars`、`mods`、`rules`、`flags`、`expireOn` 和时长/层数字段。

命令事务在 clone 上模拟，校验通过后提交并递增 revision；历史帧支持撤销。battle snapshot 包含 origin、state 和 journal，恢复会重放并比较结果。`exportPersistentCarryOver()` 不导出整局：按单位保留 persistent 状态与 `weapon`、`gear`，并带出 `items`、`pools` 和非空的 `statusTemplates`、`customElements`。

## 5. VM 运行链

1. `vm-carriers.js` 枚举单位、状态、技能、装备、区域载体。
2. `aggregateModifiers()` 按事件筛选 `mods`，汇总 `stats`、`locks`、`flags` 和 `controlPolicy`。
3. `vm-runtime.js` 装配 `vmHost`；`tactical-vm.js` 的 `scheduleHooks()` 调用宿主收集规则，`stepVM()` 推进可挂起的 frame。
4. `tactical-vm.js` 直接执行 `let`、`if`、`for_each`、`ask`，其余指令经 `vmHost.ops` 分发：检定和状态在 `vm-rules.js`，伤害、治疗与资源在 `vm-commit.js`，空间操作在 `vm-spatial-ops.js`，`perform` 在 `vm-action.js`。
5. 伤害等提交经 `vm-commit.js` 落盘并记录结构化日志；不是所有指令都要经过这个模块。
6. `combat.js` 的预览与动作路径共同消费 VM 结果，避免预览与实战双轨。

## 6. 事件与日志

VM 日志按事件记录 `targetId`、`sourceId`、状态/载体标识等 detail。`src/api/battle_report.js` 将结构化日志投影为战报文本；状态说明取自实例的 `vars`、层数、时长、`mods`、锁、标志、规则与解除条件，不另行结算状态。战报可附带按 `unitId` 隔离的 `consumables`，文本段显示每个角色的消耗、剩余数量及归零移除。
