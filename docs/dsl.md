# Tactical VM DSL

核对基线：v0.6.10（2026-12-18）

现行效果协议是 RISC 风格的战术 VM。规则由 hook、条件、程序和正交指令组成；业务词汇通过组合 `mods`、`rules`、资源、锁和事件实现，不新增业务宏。

权威源码：`src/core/vm-schema.js`、`src/core/vm-rules.js`、`src/core/vm-runtime.js`、`src/core/vm-carriers.js`、`src/core/formula.js`。辅助 AI 看到的协议由 `src/tavern/vm-effect-protocol.js` 注入。

## 1. 规则形状

```json
{
  "id": "intercept_spell",
  "hook": "before_action",
  "filter": "attacker.team != self.team && event.mpCost > 0 && self.resource.reaction >= 1",
  "listenScope": "board",
  "usesPerRound": 1,
  "program": [
    { "op": "resource", "target": "self", "pool": "reaction", "mode": "sub", "amount": 1, "requireFull": true },
    { "op": "mutate_event", "patch": { "cancel": true } }
  ]
}
```

上例让存活的旁观者每轮最多花一次反应拦截敌方耗蓝动作。规则必填 `id`、`hook`、`program`；同载体内 ID 唯一。可选 `label`、`enabled`、`priority`、`dedupeKey`、`filter`、`listenScope`、`usesPerBattle`、`usesPerTurn`、`usesPerRound`、`cooldownTurns`。按优先级从高到低派发，在即将进入规则时判断 `filter`（必须为 `true`），因此能看到先执行规则的事件修改。限次在进入时记账，不等程序成功；`cooldownTurns` 按大轮差计算。

不要混淆三层：`filter` 属于规则；`tags`、`tier`、`vars`、`mods`、`rules`、`shareRulesTo` 属于载体；`when`、`locks`、行为 `flags` 和 `controlPolicy` 属于 `mods[]` 项。载体顶层 `flags` 只接受 `undispellable`、`concept_immune`。

| 载体 | `self` 与来源过滤 |
| --- | --- |
| 单位、装备 | 常规 `self` 为持有者。单位背包消耗品与备用武器只对蓝方非召唤手操单位开放；`event.weaponId` 仍用于区分同模板的具体武器实例。进攻限定 `attacker.id == self.id`，受击限定 `target.id == self.id`；仅限本把武器实例时优先比 `event.weaponId == item.id`（含 `before_commit` / `after_damage` 在内的打击、修饰与提交链均透传本次出击武器实例 ID；仅跨同制式武器共享时比 `event.weaponTemplateId == item.templateId`）。持有枚举包括 `bagWeapons`。 |
| 技能 | `active` 随本次施放进入；持有技能的其他 hook 和 mods 并非只在使用本技能时生效。仅限本技能的事件需比 `event.skillId == skill.id`。 |
| 状态 | `self` 是受众，`source` 通常是施加者，`status` 是规则所在实例；待施加状态看 `event.statusId`。 |
| 区域 | `self` 是受影响单位。按区域覆盖判定；`after_move` 还考虑移动者途经的格子。初始区域未必有创建者，不要假定 `source.team` 是敌方。 |

`shareRulesTo` 用纯选择器扩展规则和修饰的受众；共享后 `self` 指受众，`let` 的 `scope:"owner"` 仍写原载体。技能变量按持有者与技能 ID 隔离。带 `backpackItem:true` 的技能属于持有者的独立背包；战斗动作只允许蓝方、非召唤且非 AI 受控单位使用，不能被敌方或召唤物的 AI 视图枚举。

## 2. Hooks（27）

`active`、`before_action`、`before_target`、`before_check`、`after_natural_roll`、`after_check`、`before_commit`、`before_status`、`on_lethal_p1`、`on_lethal_p2`、`after_action`、`after_move`、`after_hit`、`after_damage`、`after_heal`、`after_resource`、`after_status_applied`、`after_status_removed`、`on_status_immunized`、`on_summon_evict`、`on_death`、`on_ally_death`、`on_kill`、`turn_start`、`turn_end`、`round_start`、`round_end`。

### 指定次攻击命中检定

带模板主击的技能按 `before_action` → 扣费 → `before_target` → `active` → 逐目标刷新 `targetProfile` → `before_check` → 出骰时 `after_natural_roll` → `after_check` → 模板伤疗 → `after_hit` 执行。`active` 自己产生的子结算先完成。因此 `active` 新增的命中修饰可影响本次主击，前一个目标 `after_check` 消耗的修饰不会带到下一个目标。一次行动结束时才进入 `after_action`。

原生打击的三个只读布尔量也可用于命中修饰的 `when`。

- `event.automatic` 表示无需掷命中骰。无伤害且无豁免的非武器技能、无豁免范围主击跳过三个检定钩子。单体伤害技能 `autoHit` 保留 `before_check` 和 `after_check`。豁免仍独立掷骰，按 `event.checkKind == 'save'` 区分。
- `event.followup` 标识双持副手追击。追击单独检定，借机攻击与守望看 `event.opportunityAttack`。
- `event.hostile` 取动作计划的敌对标记。只计敌对行动或排除副手时，将相同条件加在 `when` 和计数规则的 `filter` 两处。

下例为被动技能载体片段。每第 3 次原生攻击命中检定独立加 10，命中与失手均计数。同目标 `hits > 1` 共享一次检定，`after_hit` 按命中段触发，不适合计次。

```json
{
  "vars": { "n": 0 },
  "mods": [{ "stat": "checkBonus", "checkKind": "attack", "flat": 10, "independent": true,
    "when": "!event.automatic && skill.vars.n % 3 == 2" }],
  "rules": [{ "id": "count", "hook": "after_check",
    "filter": "attacker.id == self.id && event.checkKind == 'attack' && !event.automatic",
    "program": [{ "op": "let", "scope": "owner", "name": "n", "value": "skill.vars.n + 1" }] }]
}
```

- 初始 `vars` 必须显式声明。缺值与非空数值比较会得到 `null`。`mods` 可让当前已生效的修饰进入预览 `hitChance` 和 AI 评分，预览不预演前置规则的新写入。协议中普通正加值取最高项，原文要求独立叠加才写 `independent:true`。
- 仅第 N 次将取模条件换成 `skill.vars.n == N-1`，代入具体数字。每自己回合首次用 `skill.vars.n == 0`，在 `turn_start` 以同一 `let` 写入 `0`，修饰与计数同时加 `self.inTurn`。只算常规回合时，重置、修饰与计数都加 `!self.inExtraTurn`。
- 蓄力到下一次检定用 `durationType:"until_removed"` 状态承载加值，`when` 用 `!event.automatic`，`expireOn` 取上例的 `hook` 和 `filter`。若蓄力技能本身带攻击且要留给下一招，在 `after_action` 挂状态。

`mutate_event.patch` 至少一个键，且只能取下表当前行的键；嵌套分支也不能越权。其余 20 个 hook 对事件只读，不等于禁止执行其他指令。

| hook | 可写键 |
| --- | --- |
| `before_action` | `cancel`、`consumeCostOnCancel`、`costScale`、`origin`、`ignoreLOS` |
| `before_target` | `cancel`、`redirectTarget`（改整个目标列表）、`replaceTarget`（`{from,to}` 仅换一人）、`damageScale` |
| `before_check` | `dcDelta`、`bonusDelta`、`advantageDelta`、`ignoreDodge`、`ratingDelta`、`minRating`、`forceOutcome`（`pass/fail/hit/miss/crit`）；不能写 `cancel` |
| `after_natural_roll` | `replaceNaturalRoll` |
| `before_commit` | `cancel`、`finalAmount`、`preserveLife`、`damageType`、`shareTo`、`shareRatio`、`redirectTarget`、`convertToHealRatio`；先用 `event.commitKind` 区分伤害、治疗、资源提交 |
| `before_status` | `cancel`、`redirectTarget` |
| `on_lethal_p2` | `preventDeath`；p1 可用 `heal` 等抢救，仍濒死才进入 p2 |

参与者不是固定的两个人：`after_move`、轮首尾默认通知全场存活单位；`on_lethal_p1/p2` 针对同命池成员并跨成员去重，`on_ally_death` 通知存活友军，`on_kill` 通知击杀者。`listenScope:"board"` 扩大候选监听者，但不让载体的 mods 广播给全场。

`before_action` / `after_action` 不限于打击，也覆盖移动、装填、互动等动作；结束回合、结束战斗与回答挂起选择仍走独立路径。规则缺省监听参与者（`listenScope: "participants"`）；第三方反制可用 `listenScope: "board"`、`usesPerRound: 1`，并用 `resource` 从 `reaction` 伪池扣 1（`requireFull: true` 时没有反应则中止当前规则）。

## 3. Opcodes（18）

| opcode | 用途 |
| --- | --- |
| `let` | 将表达式结果写入当前 frame 或 owner scope |
| `if` | 条件分支 |
| `for_each` | 对 selector 快照逐项执行 body |
| `check` | 概率/DC 检定，分流 `onPass/onFail` |
| `ask` | 可挂起的玩家/AI 选择，结果写入 `vars` |
| `damage` | 走统一伤害和致死管线 |
| `heal` | 走治疗倍率、拦截和 `after_heal` |
| `resource` | 资源池 add/sub/set 及 max 操作 |
| `link_pool` | 合并或拆分单位资源池 |
| `apply_status` | 施加 VM 状态，支持免疫穿透裁定 |
| `remove_status` | `target` 选持有者、必填 `where` 筛状态；常驻或不可驱散状态需 `force:true`，不等于无条件成功 |
| `mutate_event` | 改写当前允许字段 |
| `move` | 移动、推拉、瞬移和高度；只有 `push/pull` 可声明 `collisionDamage` 和 `onCollide` |
| `spawn` | 生成 unit、zone、terrain、cover 或 item |
| `despawn` | 清除指定 VM 实体 |
| `revive` | 复活并遵守 `blockRevive` |
| `perform` | `actionKind` 为 `attack`、`skill`（需 `skillId`）或 `replay`（需 `tapeRecord`），压入子动作 |
| `grant_turn` | 为 `target` 排入一个可自由决策的独立回合 |

- `let.name`、`for_each.bind`、`out`、`outCount` 定义时写裸名，读取写 `vars.<名>`。owner 写入改从 `item/skill/status/zone/self.vars.<名>` 读取。`for_each` 省略 `bind` 时，单位候选成为子帧 `target`；提供 `bind` 则保留原目标。
- `check.kind` 必填，可选 `chance/save/contest/d20/attack`。例如 `{"op":"check","kind":"chance","dc":50}` 用 d100 与阈值比较；没有 `chance:50` 字段。`rawNatural:true` 忽略自然骰面替换，不是重掷。
- `ask` 必填 `chooser/kind/prompt/out/aiPolicy`。`entity/cell` 用 `select`，`option` 用 `options:[{id,label}]`，`number` 用 `min/max`。各类均支持 `first`；此外 entity 可用 `highest_threat`，cell 可用 `best_offensive_cell/safest_cell`，number 可用 `min/max`。仅 entity 可用 `maxSelect` 多选，再用 `from:"vars.<名>"` 遍历。

每个 opcode 都必须在 `vm-schema.js` 的 `opNotes` 有中文用途与易错点说明；缺注释的节点不会生成 schema。

### 3.1 同回合加槽、独立回合与子动作

- 本回合多一次攻击用 `{"op":"resource","target":"self","pool":"attack","mode":"add","amount":1}`。动作槽用 `action`。`add` 先退已用槽，溢出扩容，每类最多 4 槽。新增容量同时增加 `apMax`，实际余额变化同步到 `ap`。`set`、`sub` 不扩容。`resource(self, 'attack')` 读未用槽。`unit.turnQuota` 每次开回合恢复为攻击、动作各 1。2 AP 行动各用一槽。
- 独立回合用 `grant_turn`。必填 `target` 可取 `self`、`target` 或单位选择器。`timing` 默认 `after_current`，在当前回合收尾后插队，已打开的共享窗口可在动作结算后挂起。`round_end` 等常规先攻走完，在轮末钩子前执行。同级先进先出。`solo` 和 `allowChain` 均为布尔值，默认 `false`。`solo:true` 仅宿主可动，连携召唤物保持原预算，锚点计时暂停。`allowChain:true` 允许在自身额外回合内再次给自己排队。已开始和待执行合计每人每轮最多 2 次，全场每轮最多 6 次。超限或默认禁止的自我连锁记录 `warning`。预览、已结束战斗和失效目标不发票。
- 立即追加指定技能、普攻或重放行动用 `perform`。子动作沿用当前回合。筛选本回合磁带可写 `candidate.actorId == self.id && candidate.turnSerial == turnSerial`。旧记录没有序号时可按 `round`、`turn` 匹配。

击杀后获得独占回合的规则示例

```json
{"id":"kill_turn","hook":"on_kill","program":[{"op":"grant_turn","target":"self","timing":"after_current","solo":true}]}
```

`<U>.inTurn` 对当前行动宿主、可行动的随主成员和已打开共享窗口中仍可行动的成员为真。独占额外回合仅宿主为真。扣完最后一点 AP 仍在自身回合内。`usesPerTurn` 单独使用会在其他单位开回合时刷新，限制自身回合需另判 `self.inTurn`。

额外回合完整触发 `turn_start` 和 `turn_end`。`event.extraTurn`、`event.soloTurn`、`self.inExtraTurn` 只读，前两者描述当前阶段，最后一项只对票据宿主为真。`turnSerial` 标识当前打开的回合。`usesPerTurn` 随独立回合刷新，`usesPerRound` 在同一大轮内累计。

## 4. stat mods、锁和 flags

`statMod.stat` 当前包括五维属性和：`movement`、`incomingDistanceOffset`、`armor`、`armorPierce`、`armorPiercePercent`、`damageMult`、`finalDamageMult`、`incomingDamageMult`、`damageFlat`、`damageReduction`、`damageReductionFlat`、`dr`、`healingMult`、`incomingHealMult`、`costMult`、`costFlat`、`checkBonus`、`dcBonus`、`resistBonus`、`dodge`、`advantage`、`initiativeFlat`、`critDamageBonus`、`critThresholdFlat`、`apMax`、`incomingAccuracy`、`intentBonus`、`intentDifficulty`、`shatter`、`power`、`hits`、`attackDistanceOffset`。

- flat-only stats：`incomingDistanceOffset`、`armorPierce`、`damageFlat`、`damageReductionFlat`、`costFlat`、`dcBonus`、`resistBonus`、`advantage`、`dodge`、`checkBonus`、`initiativeFlat`、`critDamageBonus`、`critThresholdFlat`、`incomingAccuracy`、`intentBonus`、`intentDifficulty`、`hits`、`attackDistanceOffset`。
- 受击闪避：`dodge` 是独立的 `statMod.stat`。攻方命中减去守方闪避得到净命中修正；引擎没有独立闪避检定，`statMod.checkKind` 禁止填写 `"dodge"`。例如 `{ "stat": "dodge", "flat": 15 }` 会扣减攻方 15 点命中。
- 意图对抗：攻方 `intentBonus` 加到攻方总值，守方 `intentDifficulty` 加到对抗难度，均不改变普通命中。例如猎人帽的「命中核心判定 +5」写 `{ "stat": "intentBonus", "flat": 5, "when": "event.intent == 'core'" }`。敌对打击检定前读取声明意图，检定失败后该目标分支读取 `normal`；外层 `after_action` 保留声明值，非打击事件不含此键。
- ratio stats：`damageReduction`、`dr`、`armorPiercePercent`、`shatter`。
- multiplier stats：`incomingDamageMult`、`damageMult`、`finalDamageMult`、`healingMult`、`incomingHealMult`、`costMult`。
- 控制锁：`attack`、`action`、`move`、`cast`、`reaction`、`fly`、`teleport`。
- `movement` 在单位自身层级的基础移动值上结算，再换算为战场格数。`resource(self, 'move')` 读取本回合剩余整格，与寻路预览共用预算。`resource` 节点对 `pool: 'move'` 使用整数 `add`、`sub` 或 `set`。例如在 `turn_start` 中使用 `add` 追加当回合移动格。
- flags：`preserveLife`、`blockRevive`、`blockResourceRestore`、`untargetableSingle`、`harmless`、`guaranteed_hit`、`guaranteed_crit`、`guaranteed_miss`（受击方强制失手）、`hidden`、`intercept`、`taunted`、`infiniteAmmo`、`trueSight`（无视目标隐身）。
- 动作准入：`forbidAction: true` 可配 `when` 与 `forbidReason`（1…120 字符），在扣费前拦截动作并给出理由。例如 `when: "event.mpCost > 0"` 拦截最终仍需法力的动作，`when: "event.isRanged"` 禁远程，`when: "has_tag(event, 'fire')"` 禁火系。
- 资源消耗：`pool` 按 ID 限定修饰作用的资源池，`costFlat` 先加减，`costMult` 再乘算，结果向下取整且最低为 0。基础消耗为 0 时，只有明确指定该池的 `costFlat` 能增加费用。`costRedirect: {from, to, ratio}` 在逐池缩放后按原账单单跳代扣；同一来源池取首个生效项，`ratio` 缺省为 1，改扣额向上取整，转扣 HP 至少保留 1 HP。
- 控场与载体静默：`controlPolicy.mindControl` 取 `berserk`（狂乱无差别）或 `charm`（魅惑倒戈），由 AI 代打且不修改持久阵营；`controlPolicy.forbidTargetSource: true` 禁止敌对行动命中施术者，魅惑自带该限制；`controlPolicy.suppressEquipment: true` 与 `controlPolicy.suppressPassives: true` 按底座抑制源（单位、状态、区域）位格两阶段无环静默位格更低的装备与常驻被动技能（`法则 >= 7` 与 `唯一 = 8` 天然豁免低阶结界）。

`aggregateModifiers()` 汇总每个单位在事件上下文中的 stats、locks、flags、controlPolicy。表达式型 `flat`/`mult`/`additivePercent` 在 carrier scope 中求值；按载体去重前缀与声明索引去重，持有者穿戴的两件同模板实例可以分别生效。一般数值合成为 `(基值 + Σflat) × (1 + ΣadditivePercent) × Πmult`；协议检定、减伤等还按来源归并。比例 stat 禁 `additivePercent`，其数值字面量 `flat` 取 −1…1；倍率 stat 禁 `flat`。`independent` 只适用于 `checkBonus/dodge/initiativeFlat/critThresholdFlat`。`controlPolicy` 另支持 `intentLock`、`allowFriendlyTarget`、`moraleLock:"steady"`。

## 4.1 资源池作用域

`pools` 是装备实例池的模板声明，例如武器弹药。装备规则作用域用 `item.resource.<poolId>` 读取当前实例余额，缺省为数字 `0`；`resource` 指令的 `local:true` 才读写该实例池。`event.souls` 等业务专用事件字段不属于 DSL。

`unitPools` 是挂在单位身上的命名共享池，equipment、skill、unit 模板均可声明：

```json
{
  "unitPools": {
    "souls": { "name": "灵魂", "cap": 10, "initial": 0 }
  }
}
```

初始化时同一单位的同名声明的 `cap` 与 `initial` 分别取最大值，不累加；未填 `initial` 按 0，余额不超过上限。`self.resource.<poolId>` 或 `resource(self, "<poolId>")` 只读；写入用 `resource` 指令。技能 `resourceCost: {"resource":"<poolId>","amount":N}` 可消耗命名单位池，关联装备有同名实例池时优先用实例池。标准化 AI 必须读取 roster 末尾的 `<role_readonly_index>`，复用其中 `sharedPoolLedger` 已登记的 `poolId`、名称和语义；不要把共享池写成 equipment `pools`，也不要为同一资源重新命名。

MVU 角色原本存在并被转换器绑定的单位池带有 `mvuBound` 语义，战斗结束的净变化按 `sourceMap` 写回原 MVU 路径。没有对应 MVU 字段的单位池只在本场战斗中生效，战后不会生成 MVU 写回补丁。标准化 AI 修改池的 `cap` 时应复用已有 `poolId`，不能覆盖整张 `unitPools` 表。

## 4.2 伤害类型与元素

`damageType` 统一表示内置和自定义伤害类型。14 种内置类型为 `physical`（物理）、`energy`（能量）、`mental`（精神）、`true`（真实）、`fire`（火焰）、`cold`（冰霜）、`lightning`（雷电）、`thunder`（雷鸣）、`acid`（酸蚀）、`poison`（毒素）、`necrotic`（暗蚀）、`radiant`（光耀）、`force`（力场）和 `psychic`（心灵）。`fire`、`cold`、`lightning`、`thunder`、`acid`、`poison`、`necrotic`、`radiant`、`force` 默认按能量类减伤，`psychic` 按精神类减伤。

持久自定义元素登记在 `customElements`，键必须是合法 ASCII ID，值至少包含同名 `id` 与展示用 `name`，可选 `aliases`、`category`（`physical`、`energy` 或 `mental`）与 `traits`（1 至 4 项不重复物理特质，枚举：`heat`、`ignite`、`cold`、`wet`、`shock`、`corrode`、`flammable`、`gust`）。以上五项是闭合键集合，未知键会被拒绝；状态模板的 `rules`、`mods` 也按当前战场的登记表验证。自定义元素仍使用 `damageType`，例如 `{ "damageType": "void" }`，不增加平行的 `element` 字段。`before_commit` 支持写入 `damageType`（接受 14 种内置类型与当前状态已注册的 `customElements` ID，运行时同步按 `state.customElements` 校验），同一 patch 未写 `finalAmount` 时会按新类型重算减免。

内置元素默认带物理特质（`fire` 为 `heat`+`ignite`、`cold` 为 `cold`、`lightning` 为 `shock`、`thunder` 为 `gust`、`acid` 为 `corrode`），装备与技能的 `tags` 也可附带上述特质名；转换器自动注册自定义元素时会按中文词根推断默认 `traits`。当 `state.elementalPhysics !== "off"`（`battle_init` 首行可写 `|元素交互=关` 关闭）时，动作落点、直接伤害与新生成的媒介区域会自动结算物理相变、四连通水体导电与油面/毒瘴燃爆，并按需维护 `PHYSICAL_STATUSES` 四项基础物理附着态（`wet` 潮湿、`oiled` 覆油、`burning` 灼烧、`chilled` 霜滞）。此外，原生战术动作维护 `TACTICAL_STATUSES` 四项内置战术状态（`dipped` 武器蘸取附魔、`overwatch` 警戒守望、`downed` 重伤倒地、`wounded` 重伤虚弱）。`getStatusTemplate` 按 `state.statusTemplates → STATUSES（9 个内核状态）→ PHYSICAL_STATUSES → TACTICAL_STATUSES` 顺序解析，允许用户状态模板同名覆写物理与战术状态。

```json
{
  "customElements": {
    "void": { "id": "void", "name": "虚空", "category": "energy" },
    "azure_bolt": { "id": "azure_bolt", "name": "苍蓝雷霆", "category": "energy", "traits": ["shock"] }
  },
  "damageType": "void"
}
```

## 5. Selector、spawn 和状态引用

selector 顶层只有 `from/options/of/area/where/pick`。用 `from` 取 `self/source/attacker/target`、`units/action_targets/statuses/zones/covers/terrain/cells/tape` 或 `vars.<名>`，也可用 `options` 枚举 ID。`units` 不预筛敌我、生死或自身；例如 `{"from":"units","where":"candidate.alive && candidate.team != self.team","pick":{"nearest":1}}`。`of` 用于 `statuses`，默认取 target 的状态。先按 `area`（`origin/center` 在此层，默认 self）、再按 `where` 过滤，最后 `pick`：`all`、`{first:N}`、`{nearest:N}`（相对 self）或 `{random:N}`（状态 RNG 不放回）。共享载体用纯 selector，不能随机。没有顶层 `flags/origin/sort`。`cells` 行只有 `x/y/z/kind`，表达式以 `candidate.terrain` 读取 `kind`；`candidate.cover/material` 不适用于格子。随机选格不会预筛占用，不能保证抽到空格。

`event.<field>` 只允许 `vm-schema.js` 导出的 `EVENT_SCALAR_KEYS` 闭合白名单，未知字段在 schema 阶段拒绝；表达式运行时仍对缺失字段返回 `null`。`spawn` 的 `entityKind` 决定 spec：unit 支持 `templateId/copyOf/spawnPanel/count`，zone/terrain/cover 使用区域和剩余回合，item 支持模板与数量。生成 ID 由已用数字后缀确定性递增。

区域 `zone` 除通用载体字段外，还支持可选物理媒介字段：`layer`（`"surface"` 地表层或 `"cloud"` 云雾层）、`medium`（地表层：`water`、`ice`、`oil`、`fire`、`acid`、`electrified_water`；云雾层：`steam`、`smoke`、`poison_cloud`、`electrified_steam`；声明 `medium` 时必须匹配对应 `layer`）、`blocksLOS`（布尔值，阻断非 `trueSight` 单位的视线）和 `moveCost`（`1..4` 整数，增加 `altitude == 0` 地面移动的每步消耗，飞行单位无视）。同层同格写入新媒介时自动裁剪旧媒介格点，高 `tier` 或带 `undispellable` / `concept_immune` 的高位格媒介区域不受低位格冲量覆盖；未声明 `layer` 的普通法术区域互不裁剪。

### 召唤单位

`state.summonTemplates[id]` 存放静态蓝图，至少声明 `name`。蓝图引用的技能和装备必须先在 `skills` 与 `equipment` 登记。酒馆标准化补丁可写 `/summonTemplates/<id>`，并从 `sharedSummonLedger` 查取已有蓝图。`spawn` 的 `templateId` 可以和 `spawnPanel` 同时使用，面板中的字段覆盖蓝图字段。`copyOf` 与这两个字段互斥。

- `summoner` 默认取 `self`，指定另一单位时用该单位的阵营、层级和预算。`at` 独立控制落点。状态挂在敌人身上时可用 `summoner: "source"` 与 `at: "self"` 在敌人位置生成己方单位。
- 省略 `group` 时按施术者、技能、规则和召唤形态分组。显式 `group` 可由同一施术者的多个规则共享。`stackPolicy` 默认 `replace`（顶替旧批），`fifo` 优先驱逐最早入场的成员，`cap` 保留旧成员并截断新批。`fifo` 和 `cap` 默认上限 12，可用 `maxActive` 修改。同组召唤时会清理已阵亡且未带 `blockRevive` 的旧成员及其装备。
- `turnMode` 默认 `independent`（独立回合）。`linked_group` 随锚点行动，组员各有独立移动预算，共享攻槽与动槽。`linked_each` 随锚点行动，各用自己的槽。`none` 没有自主行动槽。`turnAnchor` 缺省取召唤者。附随单位在锚点阶段开始与结束时运行自己的回合钩子和状态计时。玩家同一阶段可用 `action.actorId` 指定同阵营附随单位，`end` 结束整个阶段。
- 省略 `remainingTurns` 时持续到退场。默认 `durationUnit: "rounds"` 在轮末递减。`"anchor_turns"` 在 `durationAnchor` 的回合末递减，缺省锚点取 `turnAnchor` 或召唤者。`remainingTurns: 1` 可在当前锚点回合结束时到期。失去计时锚点后按大轮递减。到期触发 `on_summon_evict` 与死亡事件。
- `spawnPanel.stats` 各维可用公式。有效层级 `T = min(召唤者 tier, spec.tier ?? 7)`，关联属性 `A` 由 `attribute` 指定，省略时取智力与精神的较大值。单项上限为 `min(A, [8,10,12,14,16,18,20][T-1])`，总和上限为 `max(T*5, A*5-30)`。
- 批次 HP 为 `con*100*[1,2,4,10,20,40,100][T-1]*mc + 五维和`，MP 为 `(int+spi)*50*[1,2.5,6,15,35,80,160][T-1]`，SP 用同一倍率乘 `(str+agi)*50`。每只取批次总量除以 `count` 后四舍五入，HP 至少为 1。例如 `6040 / 6` 得每只 1007 HP，六只的整数上限相加为 6042 HP。显式填写 `maxHp`、`maxMp` 或 `maxSp` 时，该值直接作为每只的对应上限。

这段 `round_start` 规则在第一轮生成一只跟随召唤者行动的蓝图单位。以同一 `group` 再次召唤会用新实例顶替旧实例。

```json
{
  "id": "opening_ship",
  "hook": "round_start",
  "filter": "round == 1",
  "program": [
    {
      "op": "spawn",
      "entityKind": "unit",
      "at": "self",
      "spec": {
        "templateId": "ship",
        "group": "ship",
        "turnMode": "linked_group",
        "spawnPanel": { "mc": 3 }
      }
    }
  ]
}
```

### 分伤、牵引与连击

- `move.ignoreLocks: true` 用于 `step/teleport` 牵引，不豁免落点校验。`distance` 默认按格；原词条位移档位用 `distanceUnit:"position"`，由施放载体换算。推拉碰撞时，`collisionDamage` 缺省为 3；伤害作用于被移动者，也作用于撞到的单位或掩体（撞墙没有第二个伤害对象）。当实际移动步数小于请求步数（`blockedSteps > 0`）时进入 `onCollide` 子程序，`target` 为被移动者，事件帧公开 `event.requestedSteps`、`event.movedSteps`、`event.blockedSteps`、`event.collisionKind`（`"boundary" | "obstacle" | "unit"`）及被撞单位作用域 `collidedUnit`。
- 技能模板可选 `timing` 对象表达三段式先制/后制包络（`mode: "normal" | "preempt_stance" | "telegraph_delayed"`，`preemptOffset` / `resolveOffset` 取 `-200..200`）：`preempt_stance` 严禁带主击 `damage`、`target: "enemy"` 或敌对直伤/控制，仅在回合初先制窗预扣槽位建立警戒姿态，可配 `linkedStatusId` 与 `fallbackAction` 在后制刻度执行未触发保底；`telegraph_delayed` 在先制窗锁定施法原点与落点生成红圈预警（可配 `grantShieldFormula` 与 `interruptOn: { shieldBreak, hardControl, damageThresholdFormula }`），在 `baseInit + resolveOffset` 精确先攻刻度或轮末冲刷落点，且保持 `state.order` 恒为纯 `unitId[]`。
- `before_commit` 可通过 `shareTo` 和 `shareRatio` 分担伤害，可通过 `redirectTarget` 单跳劫持伤害/治疗/资源落盘目标（`event.redirected` 标记已改指），也可通过 `convertToHealRatio`（`0..2`）将伤害剥离暴击评级倍率后按比例转为治疗并改派 `after_heal`。`before_status` 同样支持 `redirectTarget` 抢夺状态施加目标。`after_resource` 在非伪池 `resource` 指令与主动动作扣费（`payAction`）产生实值变化后触发，公开 `event.pool`、`event.previous` 与 `event.change`。动作与提交事件还公开 `event.hasHeal`、`event.hasDamage`、`event.rating`、`event.nHit`、`event.casualties`、`event.shieldAbsorbed` 与 `event.shieldBroken`（仅当目标受击前护盾 `> 0` 且被本次伤害击穿归零时为 `1`，无盾裸血受击恒为 `0`）。`damage` 指令可选 `noReaction: true` 跳过受击方针对攻方的反伤、敌对状态施加、`perform` 反击与敌对推拉 `move`（不影响受击方自身增益与自身闪避位移）；单位或召唤蓝图可设 `unattributedDamage: true`（含原生检定打击 `after_check` 及后续提交链造成的所有伤害默认带无源隔离）与 `removeOnOwnerHardControl: true`（主人陷入锁齐 `attack/action/move` 三核心槽或无条件 `forbidAction: true` 的强控，或离场时自动退场），协议模式下 `ΔT >= 2` 的高层级非唯一攻击者对低层级 `reflection` 标签反伤规则触发时亦自动静默。
- `attackDistanceOffset` 与受击侧 `incomingDistanceOffset` 相加后修正攻击距离，距离下限为 0。`power` 修饰器只改变威力项，属性基数和武器攻击分别结算。技能模板的 `power` 和技能或武器模板的 `hits` 支持数值与公式。`hits` 默认 1，加上修饰后限制在 1 至 20。同一目标只检定一次，每段分别提交伤害并触发命中事件，有一方阵亡就结束后续段数。

状态引用使用 `statusId`、`status.vars.<key>`、`status.stacks` 和 `status.remainingTurns`。所有入口生成同一种 VM 状态实例；状态效果不再使用原生修饰对象。

持续技能、状态、区域与召唤可用 `bindToSource: true` 随来源死亡或离场清理；`concentration: true` 还会在切换至另一批专注、施术者失能或受创豁免失败时解除。同次施法产生的专注实体属于同一批。技能模板上的标记默认传给主动规则生成的状态、区域和召唤；指令可显式写 `false` 覆盖该默认值。

## 6. 安全表达式

`src/core/formula.js` 的 `validExpr`、`compileExpr`、`evaluateExpr` 只接受解析器支持的表达式，不执行任意 JavaScript。当前查询函数包括：

`min`、`max`、`floor`、`ceil`、`abs`、`cells_m`、`scale_cells`、`clamp`、`distance`、`facing_arc`、`has_los`、`resource`、`has_creature_type`、`has_status`、`has_tag`、`in_zone`、`is_immune`、`any_unit_has_status`、`count_units`、`count`、`sum`。

`cells_m(meters)` 把明确米数换算为格；`scale_cells(n)` 换算载体层级对应的档位距离。`opponent` 是当前受众在事件中的对手；例如 `has_creature_type(opponent, '魔物')` 查物种，不用名字或标签猜测。查标签用 `has_tag`。缺值为 `null`；需要兜底时写 `x == null ? 0 : x`（`x` 换成注册路径），不能调用任意 JS 方法。

装备的条件伤害修正示例：`{"stat":"damageMult","when":"timeOfDay == 'night' && event.weaponId == item.id","mult":1.5}`。预览、实战修饰及 `before_commit` / `after_damage` 提交事件均使用本次打击的武器实例 ID（副手追击使用副手的实例 ID），不是装备模板或当前主手。旧快照没有 `time` 时，夜间条件不成立；对“白昼/非夜间生效”应写正向枚举如 `timeOfDay == 'day'` 或 `timeOfDay != null && timeOfDay != 'night'`。

`has_los(observer, point)` 检查两个实体或坐标间视线是否通畅（计入地形墙体、`blocksLOS` 云雾区域及观察者 `trueSight`）。公式上下文提供 `self`、`attacker`、`target`、`source`、`candidate`、`status`、`zone`、`skill`、`item`、`event`、`vars`、`round`、`turn`、`timeOfDay`、`cellM`、棋盘尺寸和资源/层数/变量引用。单位作用域公开 `altitude`、`sourceId`、`summonGroup`、`sourceSkillId`、`level`、`reactionAvailable`、`count`、`maxCount`、`unitMaxHp` 、轻量造物标志 `construct`、`invulnerable`、`noCellCost` 以及本回合遥测字段 `movedCellsThisTurn`、`usedInspectThisTurn`（`0/1`）、`usedLocateThisTurn`（`0/1`），可用 `count_units("candidate.alive && candidate.summonGroup != null && candidate.summonGroup == self.summonGroup")` 统计存活同组成员。

## 7. 校验与执行

1. 酒馆 `src/tavern/prompts.js` 注入 `vm-effect-protocol.js`：指令字段、hook 可写键、spawn spec 来自 schema，函数签名来自公式注册表；提示词不是另一个解释器。`src/tavern/converter-effects.js` 检查摄取的声明，`src/api/validation.js` 用当前状态的注册表验证规则、载体、模板与引用。定位错误用 `vmRuleError` / `vmStatModError`（如 `program/0/patch`）。
2. `src/core/vm-runtime.js` 提供 host、动作入口和限次记账；`vm-carriers.js` 收集非 active 监听者、排序去重并汇总 mods；当前动作的 active 规则由 host 加入。`vm-action.js` 推进动作阶段。
3. `src/core/tactical-vm.js` 调度事件并逐步执行可序列化帧；保存的是栈、事件、寄存器与 `pendingAsk`，不是 host 函数。玩家选择用 `answer` 恢复原帧，无需重掷或重新执行前序指令；预览在状态副本上按策略回答。步数 2000、栈深 64，超限记录 `vm_halt` 并停止余下结算，不是回滚。
4. `src/core/vm-rules.js` 处理检定、事件改写与状态；`vm-commit.js` 处理伤疗、资源落盘与两阶段致死；`vm-spatial-ops.js` 处理位移、生成和退场。不要在 UI 或酒馆提示词另写一套结算。
