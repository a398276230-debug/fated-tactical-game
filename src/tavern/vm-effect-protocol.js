import { formulaReference, formulaFunctionReference } from '../core/formula.js';
import { askPolicies, flatOnlyStats, opNotes, vmHooks, vmSchema } from '../core/vm-schema.js';

const defs = vmSchema.$defs;
const statusFlags = defs.spawn_zone.properties.flags.items.enum;
const range = schema => [
  schema.minimum === undefined ? '' : `≥${schema.minimum}`,
  schema.maximum === undefined ? '' : `≤${schema.maximum}`,
  schema.exclusiveMinimum === undefined ? '' : `>${schema.exclusiveMinimum}`,
].filter(Boolean).join(' ');

function describe(schema) {
  if (schema.format === 'tactical-expr') return 'Expr 字符串';
  if (schema.format === 'tactical-status-id') return '已定义状态 ID';
  if (schema.format === 'tactical-damage-type') return '伤害类型ID（14种内置或customElements）';
  if (schema.$ref) {
    const name = schema.$ref.split('/').at(-1);
    return name === 'expireRule' ? `{${fields(defs.expireRule)}}` : name;
  }
  if (schema.oneOf || schema.anyOf) return (schema.oneOf ?? schema.anyOf).map(describe).join(' 或 ');
  if (Object.hasOwn(schema, 'const')) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.includes('divine_kingdom') ? '登神位格枚举' : schema.enum.join(' / ');
  if (schema.type === 'array') return `数组<${describe(schema.items)}>${schema.minItems > 0 ? `（至少 ${schema.minItems} 项）` : ''}`;
  if (schema.properties) return `{${fields(schema)}}`;
  if (schema.type === 'object' && schema.propertyNames) return `ID → ${describe(schema.additionalProperties)} 的对象`;
  if (schema.pattern === '^[A-Za-z_][A-Za-z0-9_]{0,63}$') return '标识符ID';
  if (schema.pattern === '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$') return '实体/模板ID';
  if (schema.pattern === '^vars\\.[A-Za-z0-9][A-Za-z0-9_-]{0,63}$') return 'vars.<名>';
  if (schema.pattern === '^[a-z0-9][a-z0-9_-]{0,31}$') return '小写标签';
  if (schema.pattern === '\\S') return '非空文本';
  if (schema.pattern) return `字符串（${schema.pattern}）`;
  return [schema.type, range(schema)].filter(Boolean).join(' ');
}

function fields(schema, omit = []) {
  return Object.entries(schema.properties).filter(([key]) => !omit.includes(key))
    .map(([key, value]) => `${key}${schema.required?.includes(key) ? '' : '?'}: ${key === 'controlPolicy' ? 'controlPolicy对象' : key === 'unitPools' ? 'unitPools表' : key === 'spawnPanel' ? 'spawnPanel蓝图' : describe(value)}`).join('，');
}

const instructions = defs.opcode.oneOf.map(schema => {
  const op = schema.properties.op.const;
  return `• ${op}：${opNotes[op]} {${fields(schema, ['op', 'enabled', 'label'])}}`;
});
const eventPatches = Object.entries(defs).filter(([key]) => key.startsWith('patch_'))
  .map(([key, schema]) => `• ${key.slice('patch_'.length)}：{${fields(schema)}}`);
const spawnSpecs = Object.entries(defs).filter(([key]) => key.startsWith('spawn_'))
  .map(([key, schema]) => `• ${key.slice('spawn_'.length)}：{${fields(schema)}}`);

export const VM_EFFECT_PROTOCOL = `【战术 VM 效果协议】
rules 是规则数组。规则：{${fields(defs.rule, ['hook'])}，hook: 以下枚举}。
允许 hook 枚举：${vmHooks.join(' / ')}。
标识符格式：规则／模板／变量 ID 匹配 ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$；tag 匹配 ^[a-z0-9][a-z0-9_-]{0,31}$；载体顶层 flags 枚举为 ${statusFlags.join(' / ')}。伤害类型支持 14 种内置元素或已登记 customElements ID；8 种物理特质（heat/ignite/cold/wet/shock/corrode/flammable/gust）与媒介/附着相变由引擎在落点自动结算，常规元素技能照常填 damageType 或 tags，切勿在每个技能里手写冗长的环境检测指令！

【全局事件管线与载体作用域】
• 单次行动结算序：[准入与计费预检：costFlat/costMult → costRedirect → forbidAction] → [扣费若改实值池触发 after_resource] → before_action → before_target → hook:"active"（先跑主动规则再逐目标跑模板主击）→ before_check → after_natural_roll → after_check → [模板主击/治疗] → before_commit → [HP≤0 时：on_lethal_p1 → on_lethal_p2 → on_death / on_ally_death / on_kill] → after_damage / after_heal / after_resource → after_hit → after_action（整次动作及冲量完毕且行动者存活时触发 1 次）。
  - 动作与检定阶段：before_action 可改 costScale/cancel/origin/ignoreLOS（期间改 controlPolicy.intentLock 会自动刷新 event.intent）；before_target 可 cancel、redirectTarget（整招改指）、replaceTarget:{from,to}（范围单点替伤）、damageScale，并可读 event.hasHeal/hasDamage/backX/backY；before_check 可改 dcDelta/bonusDelta/advantageDelta/ignoreDodge/ratingDelta/minRating/forceOutcome（读 event.stat）；after_natural_roll 读 event.naturalRoll 并可用 replaceNaturalRoll 改骰；after_check 读 event.passed/hit/saved/rating/critical/naturalRoll。
  - 落盘、致死与反馈阶段：before_commit 按 event.commitKind 拦截 damage/heal/resource（可读 targetId/pool/finalAmount/sourceRuleId/weaponId/critical/ratingMultiplier/rating/nHit，可写 cancel/finalAmount/damageType/preserveLife/shareTo+shareRatio/redirectTarget 单跳劫持/convertToHealRatio[0..2，先剥离暴击倍率再转治疗并改派 after_heal]）；on_lethal_p1（遗言/治疗/换池）与 on_lethal_p2（heal 或 preventDeath 免死锁血）可读 rawAmount/finalAmount/dealt/absorbed/overkill；after_damage 公开 dealt/shieldAbsorbed/shieldBroken（仅受击前有盾>0且本次击穿归零为 1，裸血恒为 0）/casualties；after_resource 在动作实付扣费与非伪池 resource 实值变化后公开 pool/previous/change。
  - 无源伤害隔离（unattributedDamage / noReaction）：设 unattributedDamage:true 的单位（含原生检定打击 after_check 及后续钩子）或显式带 noReaction:true 的 damage 指令，自动在受击方反应帧中拦截针对攻方的反伤/扣资源、敌对 apply_status、perform 反击与敌对推拉 move（受击方对自身增益或自身闪避位移不受影响）；反伤规则载体应标 tags:["reflection"] 以接入协议 ΔT≥2 跨阶压制。
• event.intent 收敛：仅敌对单体打击链挂载 event.intent（normal / function / core / kill / concept；范围与非敌对归并 'normal'）。意图检定失败后在 after_check 及后续钩子自动回退为 'normal'（写 when:"event.intent != 'normal'" 或 event.intent == 'core' 在检定后仅意图成立时生效）；非打击事件判无意图用 event.intent == null。
• 独立生命周期钩子：
  - after_move：实际位移或高度变化后触发（attacker/target 指移动者，读 fromX/fromY/toX/toY/steps/moveKind）。
  - before_status（支持 cancel 与 redirectTarget 单跳抢状态）/ after_status_applied（读 statusId/category/tier）/ after_status_removed（读 statusId/reason）/ on_status_immunized（读 statusId/immunityOwnerId）。
  - on_summon_evict：同源旧召唤被顶替或到期前触发（target 为旧召唤物，source/attacker 为召唤者，event.sourceSkillId 为原召唤技能 ID；被动监听检 source.id == self.id 或 target.summoned && target.sourceId == self.id，禁与被动自身 skill.id 比较）。
  - turn_start / turn_end（单位回合首尾）；round_start / round_end（大轮首尾全场存活单位，读 round）。任意钩子均可用 ask 挂起选择。
• 监听范围与第三方反应（listenScope）：mods 仅对载体受众生效；非 active 规则默认 listenScope:"participants"（攻防/检定/伤疗/状态通知攻守双方，on_lethal_*/on_death 仅通知濒死/阵亡者及同命池成员，on_ally_death 默认存活友军）。第三方旁观反应（法术反制、旁观替伤/抢包、召唤者跨单位监听召唤物 on_death）必设 listenScope:"board"；耗反应槽配 usesPerRound:1 与 {"op":"resource","target":"self","pool":"reaction","mode":"sub","amount":1,"requireFull":true}。
• 生命绑定与专注（bindToSource / concentration）：skills、statusTemplates、summonTemplates 顶层及 apply_status、spawn(unit/zone) 可设（主动技能顶层 true 自动继承给本次 active 产出，指令写 false 豁免）。bindToSource 随来源离场清理；concentration 另在切换新专注、四槽全锁/无条件禁动失能或受创豁免（con/spi 取高，DC = min(30, 10 + floor(dealt / maxHp * 20))）失败时中断。
• 四类载体作用域矩阵：
  1. unit / item：self 为持有者（item.id / item.templateId 指本装备实例与模板），主副手、防具饰品与 bagWeapons 的 mods 及非 active 规则常驻。
     ① 主语隔离：持有者发起进攻/命中/击杀必写 attacker.id == self.id；持有者自身受击/拦截/濒死/阵亡必写 filter:"target.id == self.id"。
     ② 武器实例隔离：仅 kind:"weapon" 限定本把武器出击时，全管线（除致死帧外，含 mods.when、before_action/check/commit、after_damage/hit）优先写 event.weaponId == item.id（防同模板双持串味）；同制式共享写 event.weaponTemplateId == item.templateId；消耗品/装备主动交互写 event.itemId == item.id；防具/饰品/盾牌严禁加武器 ID 过滤。
     ③ 致死帧归属：on_lethal_p1/p2、on_death、on_kill、on_ally_death 中 weaponId/weaponTemplateId/skillId 恒为 null；限定特定武器或技能击杀须在 after_damage 写 attacker.id == self.id && !target.alive && event.dealt > 0 并配 event.weaponId == item.id（含斩杀补刀并入 || event.sourceRuleId == '<斩杀规则ID>'）或 event.skillId == skill.id。
     ④ 远近判定：远程攻击写 !event.melee 或 event.isRanged（无 weapon.ranged 字段）。
  2. skill：self 为持有者，skill.id 为本技能 ID。非 active 规则仅限本技能触发时必含 event.skillId == skill.id；同次主动施放因果链（如扣血后按实扣量吸血）直接写在单个 hook:"active" 内用 out 变量串联。
  3. status：self 为状态携带者，source 为施加者，status 为当前状态实例。
  4. zone：对处于 zone.area（含可选 z1..z2 海拔）内的存活单位生效，self 为区域内受影响单位；初始战场区域 sourceId 为 null，限定阵营必写 self.team == 'blue' 或 'red'（严禁写 self.team != source.team，仅动态 spawn 有施法者的区域可读 source.team）；区域监听进攻配 attacker.id == self.id，受击/拦截配 target.id == self.id；外部用 in_zone(unit, zoneIdOrTag) 查询。物理媒介设 layer（surface：water / ice / oil / fire / acid / electrified_water；cloud：steam / smoke / poison_cloud / electrified_steam；填 medium 必配对应 layer）、blocksLOS:true（trueSight 可看穿）与地面 moveCost:1..4；同层同格新媒介自动裁剪低/同位格旧媒介。
• 规则调度与限次记账：shareRulesTo 用纯选择器（pick 仅 all / first / nearest，禁 random）共享作用域；同载体规则 ID 唯一，按 priority 从高到低执行；usesPerTurn / usesPerRound / usesPerBattle / cooldownTurns 在 filter 为 true 进入规则瞬间立即记账，所有触发条件必写进 filter（勿漏入 program 的 if 导致空耗）；dedupeKey 跨多载体去重；装备 0 AP 开关用 label 设按钮名。

【Opcode】每个指令对象必填 op（闭合枚举，只接受列出的字段，? 表示可省）：
${instructions.join('\n')}
【多动边界】按原文分别编译，禁止互相替代：
• 开启额外独立回合／立即获得新回合 → grant_turn，target 必填。仅自己能行动或禁止友方、召唤物协同时必须设 solo:true，默认 false。自身击杀敌人后独占一回合用 on_kill，filter:"attacker.id == self.id && target.team != self.team"，执行 {"op":"grant_turn","target":"self","solo":true}。
  默认 after_current 等当前回合完整结算后插队，round_end 在常规先攻走完、大轮结算前执行。独立触发 turn_start / turn_end，重置移动、攻击与动作配额，刷新 usesPerTurn，保留 usesPerRound。只读 event.extraTurn / event.soloTurn 区分额外／独占回合，self.inExtraTurn 表示自身正在执行额外回合。allowChain 默认 false。
• 本回合重置或额外获得 1[攻击]/[动作] → resource(target:"self", pool:"attack"或"action", mode:"add", amount:1)，可预存，勿仅加 apMax。
• 立即追加指定技能／普攻或按原顺序重放行动 → perform(actor:"self", actionKind:"skill"或"attack"或"replay")，无消耗追加配 overrides:{free:true,ignoreSlots:true}。后二类均不开新回合。
ask 的 kind 与 aiPolicy 对应关系：${Object.entries(askPolicies).map(([kind, policies]) => `${kind} → ${policies.join(' / ')}`).join('；')}。
check：chance 用 dc 与 d100 比较（dc:25 即 25%）；未过进 onFail；状态豁免写 kind:"save" 与 statusId:"已声明ID"（默认当前帧 target 掷骰；受击钩子令攻方豁免须先用省略 bind 的 for_each(select:{from:"attacker"}) 切 target）；对抗写 kind:"contest" 配 stat 与 defenderStat（支持多属性数组如 stat:["str","agi"], mode:"any"|"all"）；d20/attack 可设 rawNatural:true。
  - ask：cell/entity 必填 select，option 必填 options，number 必填 min/max，均必填 aiPolicy。
  - out：damage / heal / resource / check / ask / spawn 支持 out:"裸变量名"（remove_status 用 outCount:"裸变量名"），后续以 vars.<变量名> 读取（spawn count>1 时 out 仅存首实体 ID，全体用 from:"units" 配 candidate.summoned && candidate.sourceId == self.id 遍历）。
• 伤害、资源、同命池与子行动（damage / resource / link_pool / revive / perform）：
  - damage：可选 ignoreArmor:true、lethal:false（保底 1 HP）、direct:false（持续/环境减免支线）、instantDeath:true（绕过护甲致死，对集群封顶扣 1*unitMaxHp）、noReaction:true（免反伤/免受击反制）。
  - resource / link_pool / revive：resource 的 add/sub/set 需 amount（sub 配 minRemain:N 保底），swap 互换两池；link_pool 如 {"op":"link_pool","units":{"from":"vars.clone"},"pools":["hp"],"mode":"link"} 合并同命池（集群单位禁 link_pool(hp)；同命池未全灭前不可单独 revive）；revive 复活倒地者（hpFlat 优先于 hpPercent，受 blockRevive 拦截）。
  - perform：skill 配 skillId，replay 配 tapeRecord（结合 from:"tape" 重放，默认免槽免耗且子行动不入带）；overrides 支持 free / ignoreSlots / ignoreRange / ignoreLOS / intent / scale / origin（overrides.intent 优先级低于范围/非敌对归零与 controlPolicy.intentLock，高于磁带原意图；无蓄力直发字段，用 scale 或前置状态表达）。
• 位移、碰撞追加与实体清理（move / onCollide / despawn）：
  - move：step/teleport 用 to，approach 配 to 与 distance，altitude 用 deltaZ 或 land:true（省参默认升空 +3；mods:[{locks:["fly","teleport"]}] 禁升空与瞬移）；push/pull 用 distance 且专属支持 collisionDamage 与 onCollide（仅当碰撞受阻 blockedSteps > 0 时触发子程序，内部 target 为被推拉者，collidedUnit 为被撞单位，可读 event.requestedSteps/movedSteps/blockedSteps/collisionKind[boundary/obstacle/unit]/collidedUnitId）。
  - despawn：entityKind:"unit" 移除召唤物且不触发阵亡/击杀；清除敌方区域 where 写 "zone.team != null && zone.team != self.team"。
• 评级升降、阈值斩杀与门禁分工：
  - 原生攻击在 before_check 可写 ratingDelta（正升负降）与 minRating 保底，如远程精准写 {"op":"mutate_event","patch":{"ratingDelta":1,"minRating":"有效","forceOutcome":"hit"}}（非必中省去 forceOutcome）。
  - 生命阈值斩杀在 after_hit（检 attacker.id == self.id && target.alive && target.hpRatio < 阈值）调 damage(instantDeath:true)。
  - 静态/条件禁招优先写 mods 的 forbidAction:true（配 forbidReason 与 when），UI 灰显且 AI 避开，仅需动态交互后再取消才用 before_action cancel:true；禁单位池恢复写 mods.flags:["blockResourceRestore"]，仅封单池恢复才用 before_commit cancel:true。
mutate_event 的 patch 至少含一个字段，仅限下列可写 hook（before_check.minRating 取值枚举：超暴击 / 强暴击 / 平暴击 / 有效 / 勉强 / 擦伤 / 失手）：
${eventPatches.join('\n')}
护盾必用 category:"shield" 状态并将剩余盾值存于 vars.shieldAmount（apply_status 须显式传 vars.shieldAmount）。
spawn 的 spec 由 entityKind 决定；unit 的 templateId 可搭配 spawnPanel 覆写蓝图，copyOf 与两者互斥，均省略时按施术者预算自动生成面板；tier、count、remainingTurns、area.radius 支持数值表达式；terrain 改写 kind 或 height（填 mode:"set"|"raise"|"lower" 必填 height），cover 生成掩体，item 发放道具：
${spawnSpecs.join('\n')}
spawn(entityKind:"unit") 优先复用 summonTemplates：随召唤者共享攻/动槽用 turnMode:"linked_group"，精锐双宠用 "linked_each"，无行动造物/图腾用 "none"，独立顺位用 "independent"；clusterCount（2..1000）直接生成同质集群召唤物；无实体造物配 construct:true, invulnerable:true, noCellCost:true, unattributedDamage:true, removeOnOwnerHardControl:true。省略 maxHp/maxMp/maxSp 时引擎按有效层级、attribute（缺省 max(int,spi)）、mc 与 count 自动切分预算。开场效果用 round_start 且 filter:"round == 1"；分伤在 before_commit 配 shareTo + shareRatio 并加 !event.shared。
zoneArea：single 仅中心格；circle/ring 必填 radius；rect 必填 rect 对象；cells 必填 cells 数组；z1/z2 可选限定三维海拔闭区间（地面z + 离地altitude，self.z 亦可读单位海拔）。

【表达式与选择器】
Expr 为 JSON 数字、布尔值或安全表达式字符串（单双引号字符串、null、算术、比较、&&、||、?: 三元与括号；无数组字面量或未注册属性路径）。
• 寄存器与载体变量：let.name、bind、out、outCount 定义写裸名称，读取一律加 vars. 前缀；空值用 null，兜底写 (x == null ? 0 : x)（禁调未注册 coalesce 函数）。实体引用可作 target:"vars.<名>"、读 vars.<名>.hp 或传入查询函数。let(scope:"owner") 写入所属载体（item.vars / skill.vars / status.vars / zone.vars / 单位自身 self.vars）。例：每第 3 次普攻命中+10，技能设 vars:{n:0}、mods:[{stat:"checkBonus",checkKind:"attack",flat:10,when:"skill.vars.n % 3 == 2"}]，after_check 检 attacker.id == self.id && event.checkKind == 'attack' && !event.automatic 用 let(scope:"owner") 令 n+1；限自身回合加 self.inTurn；原生打击只读 event.automatic / event.followup / event.hostile。
• 标签、种族与对称单位字段：
  - 标签查询：has_tag(entity, '<tag>') 支持 self / attacker / target / source / opponent / candidate / status / zone / skill / item / event / collidedUnit / vars.<名>（动作阶段 event 自动合并技能与武器/道具标签；严禁直接读 .tags）。
  - 种族查询：\`has_creature_type(opponent,'魔物')\` 查询本次交战对手的种族。进攻时对手为受方，防守时为实际攻方，无交战对手时不命中。‘对魔物全属性检定值+3’写 \`{"stat":"checkBonus","flat":3,"when":"has_creature_type(opponent,'魔物')"}\`，不限定 \`checkKind\`；‘受魔物伤害减少15%’写 \`{"stat":"damageReduction","flat":0.15,"when":"has_creature_type(opponent,'魔物')"}\`。
  - 对称字段：事件可读 event.actionType、apCost/hpCost/mpCost/spCost/poolCost/poolCostId、isRanged/melee/infiniteAmmo、skillId/itemId/weaponId/weaponTemplateId 及 weapon.attack/weapon.range；全体单位作用域（self/attacker/target/source/opponent/candidate/collidedUnit/vars.<名>）对称可读 .altitude/.count/.maxCount/.unitMaxHp/.construct/.invulnerable/.noCellCost/.sourceId/.summonGroup/.sourceSkillId/.level/.reactionAvailable/.movedCellsThisTurn/.usedInspectThisTurn/.usedLocateThisTurn。
• 战场时段（timeOfDay）与顶层标量：
  - 顶层裸变量 timeOfDay 取 4 档枚举：'dawn'（05:00–07:59 清晨/黎明）、'day'（08:00–16:59 白天/正午）、'dusk'（17:00–19:29 傍晚/黄昏）、'night'（19:30–04:59 夜晚/午夜）。例：夜间本把武器增伤写 {"stat":"damageMult","mult":1.5,"when":"timeOfDay == 'night' && event.weaponId == item.id"}，分支写 {"op":"if","cond":"timeOfDay == 'night'","then":[{"op":"heal","target":"self","amount":20}]}。无 state.time 时为 undefined，“白昼/非夜间”写正向枚举如 "timeOfDay == 'day'" 或 "timeOfDay != null && timeOfDay != 'night'"；严禁写 event.timeOfDay、time.timeOfDay、time.hour、state.time.timeOfDay 或 self.timeOfDay（不存在 actor.*/state.*/battle.*/time.* 伪命名空间）！
  - 其余顶层标量：round、turn、turnSerial、distance / distanceM（self 到 target 格距/米距）、cellM / boardW / boardH、pool（钩子内读 event.pool）；技能威力读 event.power（无 skill.power）。
• 资源池读写：self.resource.<池> 与 resource(self, '<池>') 读单位池（hp/mp/sp、伪池 attack/action/move/reaction 及 unitPools，初始默认 initial ?? 0，跨批复用 sharedPoolLedger 的 poolId）；item.resource.<池> 读当前装备实例池（resource 设 local:true 仅改装备实例池；resourceCost:{resource,amount} 先扣装备池再扣单位池）。
变量：${formulaReference}。
函数签名：${formulaFunctionReference}。count_units 与 from:"units" 均遍历含尸体与 self 的全场单位，统计存活者必含 candidate.alive；distance(a, b) 零参默认 self, target；is_immune(unit, 'idOrTag') 支持状态 ID 或标签；count('units') / sum('units', expr) 首参传集合名。
selector：${describe(defs.selector)}。
• 选择器、几何与溅射：
  - 全集过滤：from:"units" 必在 where 显式写 candidate.alive、candidate.team 与 candidate.id != self.id；of 仅用于 from:"statuses"；cells 仅含 x/y/z/terrain，不保证空格；area.shape:"rect" 选矩形，pick:{nearest:N} 按三维距离取近，options 配 pick:{random:N} 做不放回抽样。
  - 尺度与视线朝向：档位距离用 scale_cells(n)，米数用 cells_m(meters)；视线用 has_los(observer, point)，朝向扇区用 facing_arc(observer, point)（返回 'front'/'side'/'back'），before_target 可读 event.backX/backY。“每目标限一次”挂 persistent（或 1 回合）隐藏标记状态并检 !has_status(target, '<标记ID>')。
  - 命中溅射：主击保持 shape:"single"，在 after_hit（检 attacker.id == self.id && event.skillId == skill.id）以 area.center:"target" 选周围单位调 damage（省略 bind 时循环内 target 即溅射目标）。
pointRef：可写 {x,y,z?}、作用域枚举 self / source / target / attacker / collidedUnit / center 或 vars.<名称>。
targetRef：${describe(defs.targetRef)}。特定快照实体可用选择器 {"from":"units","where":"candidate.id == '<快照ID>'"}。

【声明式修饰 mods】
mods 数组每项：${describe(defs.statMod)}。至少含 stat、locks、flags、controlPolicy、forbidAction 或 costRedirect 之一；数值修饰必指定 stat。公式为 (基值 + flat 之和) × (1 + additivePercent 之和) × mult 连乘（additivePercent 用小数制如 +50% 写 0.5，禁乘 100；mult 为直接乘数）；checkKind 可限定检定类别（attack / save / contest / skill / chance / d20 / authority / flee 或状态 ID/标签）。
• 动作准入门禁（forbidAction）：{forbidAction:true, forbidReason?:"原因文本", when?:"布尔Expr"} 在预览与准入阶段直接拦截（UI 灰显、AI 避开；无 when 过滤即为全动作封锁强控）。常见条件：禁耗魔 when:"event.mpCost > 0"，禁远程 when:"event.isRanged"，禁火系 when:"has_tag(event, 'fire')"，禁移动 when:"event.actionType == 'move'"，层数门槛 when:"event.skillId == 'xxx' && self.stacks.charge < 3"。
• 分池费率与血代蓝：costFlat（基值 0，flat-only）与 costMult（基值 1，仅 mult/additivePercent）配 pool:"mp"|"sp"|"hp"|池ID 缩放单池消耗；costRedirect:{from:"mp", to:"hp", ratio?:1}（from !== to）单跳改扣至目标池 ceil(原费 * ratio)（扣 hp 自动保底 1 HP，HP 不足禁放）。
• 以下修饰只接受 flat 加值：${flatOnlyStats.filter(name => defs.statMod.properties.stat.enum.includes(name)).join(' / ')}。
• 输出侧：普攻无技能威力（动作阶段 event.power 为 0，区分普攻写 event.actionType == 'attack'，武器攻击力读 weapon.attack；stat:"power" 仅缩放技能威力，stat:"hits" 增减段数 1..20）；按比例增伤优先写 stat:"damageMult", additivePercent:"公式"（限本武器配 when:"event.weaponId == item.id"）。damageFlat（基值 0，协议正值取前三+最负）；damageMult / finalDamageMult / healingMult（基值 1，禁用 flat）；critDamageBonus（基值 0，flat 小数如 {"stat":"critDamageBonus","flat":0.3}）；critThresholdFlat（flat-only 正整数 N 将自然暴击线由 20 降至 clamp(20-N,2,20) 并同步下移暴击评级档位，天然 1 仍失手）；armorPierce（固穿 flat）；armorPiercePercent（基值 0，flat:-1..1，禁 additivePercent）。
• 承伤侧：damageReductionFlat（基值 0，正数 flat 减伤，协议正值取前三）；damageReduction（固减前，正值取前三）与 dr（固减后，正值取最高）基值均为 0，用 flat:-1..1（+0.3 即减伤 30%，禁 additivePercent；true 真实伤害仍计此二项）；incomingDamageMult / incomingHealMult（基值 1，用 mult 或 additivePercent，如受疗减半 {"stat":"incomingHealMult","additivePercent":-0.5}）。
• 机动、距离与意图/行为标志：movement 基值与 flat 按同阶单位叠加乘算后折算格数；attackDistanceOffset / incomingDistanceOffset 用 flat 偏置测距；incomingAccuracy（受击方被命中修正）、advantage（2d20 取高/低）、intentBonus（攻方意图加值，如 {stat:"intentBonus", flat:5, when:"event.intent == 'core'"}，减益填负 flat）、intentDifficulty（守方意图难度修正）、shatter（受击易伤 flat:-1..1）均为 flat-only。mods.flags 实装项：guaranteed_hit（必中免天然 1） / guaranteed_crit（必暴） / guaranteed_miss（受击必闪，失能失效） / preserveLife（致死锁 1 HP） / blockRevive / untargetableSingle / harmless / hidden / trueSight（看穿隐身与 blocksLOS 云雾） / blockResourceRestore（禁单位池正向恢复，不阻扣减/上限/local池/伪池） / intercept / taunted（敌对强嘲讽） / infiniteAmmo。
• 协议归并规则：checkBonus / dodge / initiativeFlat 在协议模式下多来源正值默认取最高一项（负值取最低一项相加），仅原文明写独立修正（如定位）时附 independent:true（critThresholdFlat 同此规则）；dcBonus 与 resistBonus 按无 statusId 通用池最高 + 指定 statusId 特定池最高归并。

controlPolicy：${describe(defs.controlPolicy)}。心智控场写 mindControl:"berserk"|"charm"；禁打来源写 forbidTargetSource:true；战意/友伤/意图锁写 moraleLock:"steady"、allowFriendlyTarget:true、controlPolicy:{intentLock:"kill"}（条件升级意图可在 before_action 挂 expireOn:{hook:"after_action"} 瞬时状态）；载体批量静默写 suppressEquipment:true / suppressPassives:true（两阶段无环提取最高抑制源位格，静默位格严格更低的装备与常驻被动，法则≥7与唯一=8豁免低阶压制）。均属 controlPolicy，禁写成 stat！

【常见误写】
• resolves 仅属于顶层 patch[i] 操作对象（{op, path, value, resolves}），严禁写进 rules[i] 或 mods[i] 内部！
• 技能冷却写在 rules[i].cooldownTurns；扣减/退还本回合槽位用 resource，改行动点上限用 stat:"apMax"。
• 不可驱散写在载体顶层 flags:["undispellable"]，勿写入 mods[i].flags；强制移除常驻/不可驱散/机制状态用 remove_status 的 force:true。
• expireOn 多条件写对象数组；before_commit / after_damage 等双端钩子切记写 filter:"target.id == self.id" 或 "attacker.id == self.id" 防止攻守同帧自触发死循环。`;
