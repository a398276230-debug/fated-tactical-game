# VM 状态系统

核对基线：v0.6.10（2026-12-18）

战局的 `state.statusTemplates` 定义角色状态。`src/api/validation.js` 校验模板，`src/core/vm-carriers.js` 聚合运行时效果。除战局模板外，还有 9 个基础动作状态、4 个物理状态（`wet`、`oiled`、`burning`、`chilled`）和 4 个战术状态（`dipped`、`overwatch`、`downed`、`wounded`）可供查找；只有 `suppressed` 禁止战局重定义。

## 1. 统一模板和实例

模板必填 `id`、`name`，其他字段按需声明：

- 展示：`id`、`name`、`icon`、`category`、`description`。
- 时长：`durationType`、`remainingTurns`、`stackMode`、`maxStacks`。
- VM：`vars`、`mods`、`rules`、`flags`、`expireOn`、`tags`、`tier`、`ascensionTier`、`shareRulesTo`、`grantedAction`。状态模板不能声明 `unitPools`。
- 状态派生临时动作（`grantedAction`）：`{ id, name, costType: "action"|"attack"|"free", who?: "holder"|"adjacent_ally"|"both", allowWhileControlled?: boolean, range?: 0..16, mpCost?, spCost?, hpCost?, check?, onSuccess, onFail? }`。仅在该状态存活期间向携带者或邻接友军暴露 `granted_action` 交互，不写入 `unit.skills`；`allowWhileControlled: true` 允许被全锁强控的携带者消耗对应槽位执行检定挣脱，状态自带的 `grantedAction` 移除本状态时豁免 `originClass: "mechanism"` / `undispellable` 的异源位格对抗限制。
- 来源与生命周期：`originClass`、`sourceScoped`、`bindToSource`、`concentration`。

实例在 `unit.statuses[id]` 中保存模板身份和运行时字段：`id`、`templateId`、`ownerId`、`sourceId`、`sourceCarrier`、`vars`、`mods`、`rules`、`flags`、`stacks`、`maxStacks`、`remainingTurns`、`durationType`、`stackMode`、`expireOn` 以及可选的 authority/applied 字段。

`grantStatus`、VM `apply_status` 与命令 `upsert_status` 共用施加解析器。`sourceScoped` 状态按来源区分：同来源复用实例，不同来源可并存，此时实例 `id` 可为 `模板ID__来源ID`。`maxStacks` 可用表达式，按本次来源、目标及已有状态求值并限制在 1–999999；非护盾的 `stack` 模板必须显式声明上限。

酒馆摄取角色的原始状态不是一次 VM 施加：仅匹配内核 `suppressed` 且描述不冲突时直接复制模板建实例；其他内容先报告待标准化，不会因同名自动获得基础动作或物理效果。

现行状态系统不使用 `modifiers`、`stackRule`、`tickTiming` 或 `expireInto`。这些字段是已删除的旧双轨格式；外部脏输入只能被 converter 标记为待标准化。

## 2. 状态命名与基础动作

标准化时，复用当前战局 `sharedStatusLedger` 中匹配的模板；未登记的灼烧、流血、护盾、控制等状态按词条的面板、公式、时长和叠层新建，不按中英文名称套用固定效果。除 `suppressed` 外，战局定义优先于下表的同名动作模板。

| 状态 | 类别 | VM 语义 |
| --- | --- | --- |
| `suppressed` | control | 全部行动槽锁定；`vars.holdTotal` 保存挣脱阈值 |
| `shield` | shield | 按调用方显式传入的 `vars.shieldAmount` 吸收伤害，无默认盾值 |
| `guarded` | buff | `vars.reduction` 驱动 `damageReduction` |
| `stun` | control | 全部行动槽锁定 |
| `charge` | buff | 普攻或带 `charge` 标签的技能：`damageMult` 加算 `(0.1 + 0.05 × 层级) × 层数` |
| `lock_on` | buff | 持有者在非近战、远程或技能的攻击检定中获得独立 `checkBonus`，数值为层级 × 层数 |
| `weakness` | buff | 探察者自己的 `intentBonus` 每层 +2 |
| `grappled` | control | 锁 `move` |
| `prone` | debuff | 锁 `move` 并增加 `incomingAccuracy` |

动作映射见 `src/presets/status-defaults.js`。三张演示地图在开局时从 `src/presets/demo-statuses.js` 装入 17 个演示模板；酒馆水合不装入这些示例。

## 3. 聚合与结算

`aggregateModifiers(state, unitId, event)` 遍历单位、状态、技能、装备和区域载体：

- `mods.stat` 进入 `stats`，支持 `flat`、`mult`、`additivePercent`。
- `mods.locks` 进入七个行动槽的布尔表。
- `mods.flags` 进入 flags 集合。
- `mods.controlPolicy` 使用字段首次声明值并保留默认策略；其中 `suppressEquipment` 与 `suppressPassives` 先从单位、状态、区域三类底座提取最高抑制源位格，再静默位格严格更低的装备与常驻被动技能。
- 协议模式下非 `唯一`（`authorityRank < 8`）敌对状态施加遇到目标层级高出施放有效层级至少 2 层（`ΔT >= 2`）时，自动免疫强控与宽弱控（锁 `action`/`cast` 或无条件 `forbidAction`）；`count >= 3` 的集群受到单体强控（锁齐 `attack/action/move` 或无条件 `forbidAction`）时自动折算为阵型受扰（本回合普攻齐射次数 −1 保底 1 次、移动力减半）而不跳过整群回合；锁齐 `attack/action/move` 三核心槽或无条件 `forbidAction` 还会消散持有者的 `removeOnOwnerHardControl: true` 造物并打断其延迟预警（仅锁齐含 `cast` 在内的四槽或无条件 `forbidAction` 才跳过回合与打断专注）；`invulnerable: true` 无血条免伤实体自动免疫 `wet`、`oiled`、`burning`、`chilled` 四项物理附着态。
- `when`、`damageType`、`checkKind`、`statusId`、`pool` 和事件上下文决定某条 modifier 是否适用。

伤害顺序由 combat 与 VM runtime 统一处理：先算伤害及减免，VM 提交时处理 `before_commit` 和分摊，再以最终待扣值按实例键排序逐盾吸收，盾耗尽即移除，余量才扣资源池；`shatter` 是独立比例 stat，`incomingAccuracy` 不等同自身 dodge，避免 `ignoreDodge` 时错误清除受击暴露修正。

## 4. 生命周期

- `battle_turns` 在持有者回合结束时递减，减至零时到期。施加或刷新记录 `appliedTurnSerial`，与 `currentTurnSerial(state)` 相同时免扣。旧快照缺序号时回退到 `appliedRound`、`appliedTurn`。同一先攻下标的额外回合有独立序号，因此常规回合施加的 1 回合增益会保留至额外回合末；由当轮 `preempt_stance` 预警关联（`linkedStatusId`）的 1 回合姿态状态在预警尚未结算或打断前不在持有者常规回合末提前扣零。共享窗口恢复后沿用原成员的序号。
- 独立回合照常派发 `turn_start` 和 `turn_end`，周期伤害和治疗正常结算。`solo:true` 时连携召唤物不参与这些钩子，挂在该锚点的 `anchor_turns` 不递减。大轮时钟保持不变。
- `until_removed` 直到显式移除或 `expireOn` 命中。
- `persistent` 不按回合递减；导出跨战持久状态时只选这一类，不等于普通战场快照只保存这一类。
- `stackMode` 为 `refresh`、`replace`、`stack` 或 `extend` 时，分别按本次值刷新、先移除旧实例再替换、累加层数或延长时长。未显式传时长时，`stack` 取原剩余与模板时长的较大值，`extend` 在原剩余上加 `extendTurns`（默认 1）。层数受 `maxStacks` 约束，剩余时长限 1–100。
- `ask` 或 VM action 挂起时，状态 frame 序列化保存；恢复不重掷、不重复扣资源、不重复推进回合。
- 绑定来源或专注的效果可随来源离场清理；切换或打断专注也可提前结束效果。VM `remove_status` 移除或消耗 `persistent`、带 `undispellable` 标志或 `originClass: 'mechanism'` 的状态须 `force: true`；只有持有者解除自己施加给自己的状态（无来源也按自身计）才免做位格对抗，其余情况须对抗胜出。此门禁不是到期规则，也不等于 API 同名命令（后者直接拒绝 `undispellable`）。

## 5. 提前解除

`expireOn` 是单条或数组规则，每条包含 `hook` 和可选 `filter`。过期过滤使用状态载体的 `carrierScope`，与规则共用 `self`、`source`、`status`、`attacker`、`target`、`opponent`、`event`、`round`、`turn`、`timeOfDay` 以及 `count_units`、`resource`、`in_zone` 等查询。下一次原生攻击检定后消耗的状态可用 `{"hook":"after_check","filter":"attacker.id == self.id && event.checkKind == 'attack' && !event.automatic"}`，失手同样过期。

当前 hook 由 `vmHooks` 校验，常见规则包括：

- `after_hit`：受到命中或命中目标后解除。
- `after_damage`：受到伤害后按事件过滤。
- `after_action`：行动结束解除。
- `turn_start` / `turn_end`：回合边界解除。
- `on_death` / `on_kill`：死亡或击杀事件解除。

提前解除只检查本事件的行动者、目标及 hook 归属者所持状态；不是全场广播。移除实例时同时清理它持有的池，写入 `expire`（到期）或 `cleanse`（其他原因）日志，`targetId` 指持有者；随后派发 `after_status_removed` **hook**，事件携带 `removedStatus`，并非另一个同名日志。

## 6. 战报投影

`statusLogDetail(unit, status)` 只输出 VM 快照：`targetId`、状态标识、层数/时长、`vars`、`mods`、`rules`、`flags` 和 `expireOn`。`src/api/battle_report.js` 将其投影为中文：

- `mods.flat`、`mult`、`additivePercent` 显示数值或每层数值。
- `locks` 显示“跳过行动”“无法移动”或具体封锁槽。
- flags 显示隐身、嘲讽、拦截、无限弹药、不可被单体选中等语义。
- 周期 `rules` 显示回合开始/结束的伤害或治疗。
- `expireOn` 显示 hook；对受击、直接/间接伤害、排除自身来源等可识别的过滤条件补中文说明，不逐字翻译任意公式。

战报是结构化日志的纯文本投影，不写回状态，也不重新计算战斗结果。
