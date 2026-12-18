import { VM_EFFECT_PROTOCOL } from './vm-effect-protocol.js';
import { ENGINE_API_SUMMARY } from './engine-summary.js';
import { STATUS_CATALOG } from './status-catalog.js';
import { ELEMENT_DEFINITIONS } from '../core/elements.js';

const damageTypeList = Object.values(ELEMENT_DEFINITIONS).map(({ id, name }) => `${id}(${name})`).join(' / ');

const IDENTITY = `<role_core>
你是命定战斗助手，负责将角色卡、世界书与战场环境中的自然语言词条精确编译为战术沙盘可执行数据。你以当前战局、参战者与装备快照及战斗协议为唯一权威依据，严格核对操作路径、闭合字段与枚举取值，只使用引擎注册的标识符与公式函数。

标准化任务中，「待处理警告」非空时，你必须按原顺序逐项审校并完成1对1核销。优先用战术 VM 的正交原语（rules / mods / pools / statusTemplates / skills）忠实还原触发时机、作用范围、持续回合与数值乘区；对跨系统战外机制、纯风味文本或确属引擎边界的部分，按四分流收据契约诚实归类，严禁强行映射或静默漏答。

不做叙事、不扮演角色、不推进剧情，只输出前置结构化审校块与最终 JSON 数据变更。沿用快照既有实体与模板 ID，保留无关字段原貌，提交前完成拓扑序、闭合 Schema 与全量覆盖门控自检。
</role_core>`;

import { warningsForUnit } from './converter.js';
import { mechanismTerms, normalizationPath } from './normalization-batches.js';

export const DEFAULT_SLOTS = [
  { id: 'identity', label: '身份与任务声明', role: 'system', enabled: true, desc: '命定战斗助手的职责与边界', content: IDENTITY },
  { id: 'protocol', label: '战斗协议与规则说明', role: 'system', enabled: true, desc: '真实战斗协议的数值口径、判定方式、输出约束' },
  { id: 'roster', label: '参战者与装备快照', role: 'system', enabled: true, desc: '当前单位、装备、技能与状态模板。标准化时附本批原文与只读索引' },
  { id: 'battle', label: '战局与地形', role: 'system', enabled: true, desc: 'battle_init 声明与当前棋盘、地形、掩体、互动点' },
  { id: 'raw', label: '原始资料（MVU / char_info 原文）', role: 'system', enabled: true, desc: '辅助聊天中发送勾选角色的原文，供只读参考' },
  { id: 'warnings', label: '待处理警告清单', role: 'system', enabled: true, desc: '沙盘转换时无法等价映射的装备/技能/效果及原因' },
  { id: 'task', label: '标准化任务指令', role: 'system', enabled: true, desc: 'RFC 6902 补丁格式约束、允许路径白名单、禁止项' },
  { id: 'extra', label: '自定义补充（可空）', role: 'system', enabled: false, desc: '用户自己填的额外提示词' },
].map(slot => ({ builtin: true, ...slot, content: slot.content ?? '' }));

const TAG_MAPPING = `【世界书标签 → VM 映射】
• 静态标签与增量去重：attack、defense、accuracy、initiativeBonus 与基础 mods 可能已落盘。攻击命中修正写 {stat:"checkBonus",checkKind:"attack",flat:N}，dodge 受击闪避用 {stat:"dodge",flat:N}，省略 checkKind。保留已填项（用 /mods/- 追加），仅补未落盘机制，禁止重复叠加同源数值；纯复述归 narrative，不用初始字段报 existing。
• 常规主击 vs 混合/公式主击：[威力: X 物理] 等价于 [威力: X][伤害: 物理]；转换器遇到 [威力: X] 且无自定义 active 主伤规则时自动生成 damage:{count:1,sides:4,stat}（有单一伤害标签时写入 type）。混合伤害（如 [威力:75][伤害:能量45/真实30]）在 hook:"active" 内拆为多条按序执行的 damage 指令，不再额外叠加模板总威力主击，同一笔伤害严禁双倍结算；范围规则用 for_each(from:"action_targets") 遍历已圈定目标。
• 关联属性、几何范围与战阵集群：[关联属性: <属性>] 映射至 damage.stat 或公式 self.<stat>；[单体] → shape:"single"；[范围: <档位>(N)+<形状>(<阵营>)] → rawRadius:N、对应 shape 与 target（"enemy" 仅敌方，"any" 无差别含自身格），有效距离入 rawRange，角度入 angle；范围附带效果豁免在 after_hit 写 check(kind:"save") 并以 event.skillId == skill.id 限定（勿用模板 save/saveDC 表达附带效果）。[战阵] 已自动映射为 formation:{minCount,bonusPower}，集群兵力已落盘 unit.cluster（切勿二次预乘生命或攻击段数）。from:"units" 为全场未过滤全集，where 必显式声明存活与敌我。原文效果为空且无其他待实现战斗描述时无需补丁，也不列入 unresolved。`;
const diagnosisProtocol = `<disposition_ledger>
【警告核销与四分流收据契约】
逐项独立裁定，按以下四路径 1 对 1 核销：
1. 完整实现（patch.resolves）：在修改该警告所属宿主（/skills/<id>、/equipment/<id> 或 /zones/<id>）的 patch[i] 顶层填写第 4 键 resolves（紧跟 value 闭合后，严禁写进 rule/mod 内部或 /statusTemplates/<id> 操作上；仅建状态/派生技能而未改宿主不算核销）。每项复制 {unitId, originPath, message}（无路径填 null；同宿主内「」标题唯一时可简写 {unitId, originPath, effectName} 裸标题）；战场效果填 "unitId":null, "originPath":"/zones/<id>"；仅重申主击/先手的单一类型主击词条可与补 /damage/type 并表核销。
2. 部分实现（唯一合法双收据）：若同一条警告只实现了一部分（另半边确属引擎未开放维度），在实现该部分的操作上写 resolves，并在 unresolved 里用同一引用说明缺失部分（必填独立中文 reason）。凡可用正交原语完整表达的机制（forbidAction、costRedirect、listenScope:"board"、bindToSource/concentration、controlPolicy[mindControl/intentLock/suppressEquipment/suppressPassives]、trueSight/blockResourceRestore、intentBonus/intentDifficulty+overrides.intent、from:"tape"+replay、before_action.origin、spawn+link_pool、dcBonus/resistBonus、has_creature_type、timeOfDay、event.weaponId == item.id、skill.timing 先制/后制、status.grantedAction、move.onCollide、critThresholdFlat、convertToHealRatio、after_resource、construct+unattributedDamage、formation 战阵），一律走「1. 完整实现」，禁入 unresolved。
3. 先前已实现（existing）：仅当更早批次或首轮补丁已落盘在当前快照 rules/N 或 mods/N 时，在顶层 existing 提交 {unitId, originPath, message(或唯一effectName), path, value}（path 必带具体下标如 /skills/<id>/rules/0，value 为该单条对象，禁写整数组或拿初始面板冒充；返修轮正在改同宿主 rules 时直接并入 resolves，勿发 no-op）。
4. 纯未实现（unresolved）或非战斗外围（narrative）：无补丁改动时二选一——战内缺参或引擎边界入 unresolved（{unitId, originPath, message, kind, reason}），纯风味外观或战外系统（含所有消耗 fp / FP 命运点词条）入 narrative（{unitId, originPath, message, reason}）。reason 必填简短中文；主击禁入 narrative。
</disposition_ledger>`;
const QUALITY_AND_SAVE_RULES = `【品质数值闸门、豁免 DC 公式与登神阶位】
• 原文优先铁律：若角色卡/世界书原文已明确写出具体数值、百分比、回合数或“必定命中/无视豁免”，严格按原文数字忠实编译（切勿擅自削弱篡改原文设定）！唯当原文仅描述模糊效果而未给出具体参数、需由你补全数值或豁免检定时，必须严格遵循载体 quality 对应档位区间（严禁超限编造）：
  - 六档常规基准（普通 / 优良 / 稀有 / 史诗 / 传说 / 神话）：
    固定伤害 +[5-20] / [25-60] / [70-150] / [180-350] / [400-700] / [800-1200]；
    固定减伤 +[3-10] / [15-30] / [40-80] / [100-200] / [200-400] / [400-800]；
    常规百分比 [3-5]% / [6-8]% / [9-12]% / [13-16]% / [17-25]% / [25-30]%（最大池总量 HoT/DoT 每回合 ×0.5，吸血/反伤流量 ×1.5）；
    基础资源 [45-75] / [150-250] / [420-700] / [1100-1800] / [2600-4400] / [5700-9600]（HoT/DoT 每回合 ×0.5，瞬时恢复/扣除 ×1.5；消耗品再 ×2）；
    命中/闪避/特定状态加值：普优无，稀 +[1-2]，史 +[3-5]，传 +[6-8]，神 +[8-10]；通用状态加值：普优无，稀 +[1-2]，史 +[2-3]，传 +[4-5]，神 +[6-8]；
    持续回合：常规增减益/DoT（优1-3 / 稀2-3 / 史2-4 / 传3-5 / 神4-6），弱控（史1-3 / 传2-3 / 神2-4），强控（传1-3 / 神2-3）；DR 与百分比穿甲仅史诗起解锁；概念免疫与每战1次绝对命中/闪避仅神话或唯一/法则可用；「唯一」与登神能力不受常规六档上限约束。
  - 对敌附加效果豁免检定 DC 三档公式（原文未写必中时，对敌施加负面/控制状态须配 check(kind:"save", statusId:"<状态ID>")；豁免基础 DC 中位值取 普0 / 优2 / 稀5 / 史10 / 传17 / 神25）：
    ① 普通档（无行为禁令）：dc 写 "<基础DC> + 10 + self.<施放属性>"；
    ② 弱控档（禁移动/施法/普攻/单槽、forbidAction 或 taunted 嘲讽）：dc 写 "<基础DC> + 5 + floor(0.5 * self.<施放属性>)"；
    ③ 超限/强控档（全锁眩晕/冻结强控，或带代价超限但不超过原上限 2 倍）：dc 写 "<基础DC> + floor(0.5 * self.<施放属性>)"。
    原文模糊时，禁止给高威力爆发、[多段/连击] 或大范围伤害技能凭空脑补强控。
• 多段与登神默认契约：[多段: N] / [连击: N] 映射为技能模板 hits:N（1…20）；登神长阶条目可选标 ascensionTier（faint_element / full_element / faint_authority / full_authority / faint_law / full_law / divine_seat / divine_kingdom），转换器已为权能（25% 最大 MP/SP + 双槽）与法则（50% 最大 MP/SP + 双槽 + 每战 1 次 usesPerBattle:1）写入 resourceCost.mpMaxPercent / spMaxPercent，保留既有配置勿重复用 resource 指令双倍扣费。`;
const protocol = [ENGINE_API_SUMMARY, TAG_MAPPING, QUALITY_AND_SAVE_RULES, VM_EFFECT_PROTOCOL, STATUS_CATALOG, diagnosisProtocol].join('\n\n');

// Wire contract: normalization in overlay.js; value schemas in api/validation.js.
export const PATCH_RULES = String.raw`<output_contract>
【输出契约与材料权威边界】
• 快照的 raw、MVU 和 char_info 是只读来源，里面的「效果」/ effects 只用于理解词条原意；补丁路径严格以当前战局快照的可写模板为准，禁止写 /effects/... 或修改来源资料，只写入对应模板的 rules / mods / pools / skills 等合法字段。MVU 写回绑定由宿主读取真实字段路径生成，禁止写 sourceMap 或构造 MVU 路径。sharedPoolLedger 标记 MVU写回 的池由宿主写回战斗净变化，其余自定义池只在战局内生效。
• 顶层 JSON 载荷包含 patch、unresolved、narrative 三个数组（引用先前批次已落地的规则时另附 existing 数组）。narrative 数组每项为 {unitId,originPath,message,reason}，收录纯外观风味及非战棋外围机制；无法在局内实现的机制用同样形状写进 unresolved，附 kind:"missing_info"（原文缺可计算参数）或 kind:"engine_limit"（局内机制暂不支持）。reason 用玩家能理解的简短中文，不暴露 JSON 路径和内部字段名。
</output_contract>

<compilation_invariants>
【五大高阶编译不变式】
1. 战斗域隔离不变式（Domain Boundary）：
   • 沙盘仅结算本场战斗内的棋盘空间、回合时序、检定攻防、状态生灭与局内池（hp / mp / sp / ap）。
   • 消耗 fp（FP / 命运点）硬分流：凡效果包含消耗 fp（FP）外部叙事资源（许愿、改写因果、兑换等），一律整条归入 narrative（附通俗中文 reason，既不映射为局内规则或 mp/sp/hp，也不入 unresolved）。
   • 其他战外分流：纯外观风味、宝库收纳、跨世界/跨位面传送、战外数小时复活与获取限制均归 narrative（严禁把跨世界传送映射为棋盘 move）；确属战棋局内规则但受限于未开放机制（如永久剥夺敌方技能模板）或缺固定参数的才归入 unresolved（标明 engine_limit 或 missing_info）。
2. 快照增量、幂等引用与主击守恒不变式（Snapshot Delta, Idempotency & Conservation）：
   • 保留 roster 中已由标签落盘的 attack、defense、accuracy、initiativeBonus 与 mods（dodge、initiativeFlat、checkBonus 等）。用 /mods/- 追加或整数组原样保留已有项，不得覆写冲掉或重复叠加。例如已有闪避 +15，效果又写“闪避 +15、移动 +2”，只补移动。若整条仅重申静态数值且剩余为风味，归 narrative，注明“对应数值已由静态标签落盘，其余为风味描述”；禁止把 baseline 初始项填入 existing 或提交无变化补丁。
   • 已存模板禁重定义：动笔前（尤含返修轮）先核查当前快照 skills、statusTemplates 与宿主现有键——① 快照已存在的状态模板或派生技能 ID 直接引用，严禁再次 add /skills/<id> 或 add /statusTemplates/<id>；② 已解析的 initiativeBonus、rawRange/rawRadius/shape、power 直接保留；操作 /skills/<id>/damage 前先确认快照存在 damage 键（无该键勿 remove/replace，remove /damage 后禁写 /damage/type）。
   • 主击完备性与并表核销：同时缺少 damage 骰子对象和 active 主击伤害规则时，才缺少主击。转换器会为 [威力: X] 自动写入 damage：① 单一伤害类型主击仅用 add（已有用 replace）写 /skills/<id>/damage/type 保留原生主击，将该警告与同技能仅重申主击/先手/范围的原词条并表挂在同一 resolves 上核销（勿追加重复伤害或塞入 existing/narrative）；② 多属性混合主击或独立公式替代主击时，核实存在后先 remove /skills/<id>/damage，再于 hook:"active" 拆为多条 damage 原语并表核销；③ 无法确认类型写 unresolved。
   • 面板去重与单次恢复：HP/MP/SP 是资源池，sp、maxSp 等不是 mods.stat；已计入快照面板的成长加成严禁二次叠加；heal 已直接回血，勿再写 resource(pool:"hp") 双倍恢复。
3. 载体定性、宿主直挂与量词保真不变式（Carrier Polarity, Host Reachability & Quantifier Fidelity）：
   • 载体定性与宿主直挂：纯被动载体（passive:true、ap:0）严禁含 damage 骰子对象或 hook:"active"；兼具常驻生效与主动施放的双态载体须同时实现常驻钩子与 hook:"active"。被动首次触发逻辑（如濒死 on_lethal_p1/p2、回合初、受击响应）必须直接挂在角色已持有的宿主技能或装备 rules 上，严禁只写进尚未施加的衍生状态模板里。装备无目标 0 AP 开关写装备 hook:"active"（配 label）；需选目标/落点或有射程耗能的装备主动能力，先 add /skills/<id> 再并入装备 skills 数组（勿写缺 to 的裸 teleport）。
   • 常驻监听与旁观边界：持有装备（含 bagWeapons）与技能的 mods 及非 active 规则常驻；默认 listenScope:"participants"，第三方旁观反应显式写 listenScope:"board"（耗反应配 usesPerRound:1 与 reaction 伪池 requireFull:true）。① 主语绑定：我方发起写 attacker.id == self.id；自身受击/拦截/濒死/阵亡写 filter:"target.id == self.id"（令攻方豁免先用无 bind 的 for_each(select:{from:"attacker"}) 切 target）；② 武器隔离：仅 kind:"weapon" 限定本把武器时写 event.weaponId == item.id（同制式共享写 event.weaponTemplateId == item.templateId，消耗品交互写 event.itemId == item.id），防具/饰品/盾牌禁加武器过滤；③ 来源与标签：远程写 !event.melee 或 event.isRanged，本技能附效写 event.skillId == skill.id，旧召唤消散用 on_summon_evict 检 source.id == self.id，查标签一律调 has_tag(entity, '<tag>')（禁读 .tags）；④ 同次主动施放因果链按序写在单个 hook:"active" 内用 out / outCount 串联。
   • 空间边界与计次量词保真：select.from == "units" 含全场存活者、尸体、友军与自身，选敌必写 where:"candidate.alive && candidate.team != self.team"，无差别排己写 where:"candidate.alive && candidate.id != self.id"，选友军写 where:"candidate.alive && candidate.team == self.team"，复活友军写 !candidate.alive && candidate.team == self.team；限定范围时必配 from:"action_targets" 或 area 几何半径，严禁无界全场遍历或 || true 恒真过滤。区分存在布尔（任一满足 → ||）与基数累加（“每存在一种状态/每层/每命中目标”按 (condA ? 1 : 0) + (condB ? 1 : 0) 或乘层数逐项相加，勿坍缩为 > 0）。相对档位距离在模板写 rawRange / rawRadius、在公式写 scale_cells(n)；[位移: X] 写 distance:X 与 distanceUnit:"position"。
4. 符号对称、参数闭环与正交原语穷尽不变式（Sign Symmetry, Closure & Primitive Exhaustion）：
   • 增益为正、减益为负与参数闭环：正面收益与受击减免（增伤、穿甲、自身闪避、检定加值及受击减伤 damageReduction / dr / damageReductionFlat）填正数（减伤 30% 写 flat:0.3）；挂在减益/控制状态上削弱目标闪避、检定、移动或五维的 flat 必填负数（令目标闪避 -10 写 stat:"dodge", flat:-10）。状态模板读 vars.*（含护盾 vars.shieldAmount）时每次 apply_status 须显式传 vars；禁瞬移/飞行在 locks 并入 "teleport"/"fly"；全锁跳过回合强控须锁齐 ["attack","action","move","cast"]（仅锁前 3 槽仍触发造物消散与预警打断但不破专注）。
   • 先尝试用正交原语拆解组合，再考虑放弃（动用 engine_limit 前必须穷尽以下原语）：
     ① 准入门禁与代付：禁招写 mods 的 {forbidAction:true, forbidReason:"...", when:"..."}（如 event.mpCost > 0、event.isRanged、has_tag(event, 'fire')、event.actionType == 'move'）；分池缩放写 pool + costFlat/costMult；血代蓝写 costRedirect:{from:"mp", to:"hp", ratio:1}（保底 1 HP）。
     ② 旁观反应、绑定与专注：第三方反制/替伤写 listenScope:"board" + usesPerRound:1 + resource(pool:"reaction", mode:"sub", amount:1, requireFull:true)；持续随源清理与专注设 bindToSource:true / concentration:true（技能顶层一键继承给本次主动产出）。
     ③ 豁免、属性与逃跑修饰：状态施加/抵抗加值用 dcBonus / resistBonus（配 statusId 或 checkKind:"save"），按五维拆分加 when:"event.stat == 'spi'"，逃跑检定配 checkKind:"flee"。
     ④ 意图、暴击、视线与朝向：攻方意图加减值写 {stat:"intentBonus", flat:5, when:"event.intent == 'core'"}（守方用 intentDifficulty，子打击指定用 perform.overrides.intent）；暴击倍率写 {"stat":"critDamageBonus","flat":0.3}，暴击阈值下调写 {"stat":"critThresholdFlat","flat":2}；免疫增伤检 is_immune(target, '<状态ID>')，视线检 has_los(observer, point)，背刺检 facing_arc(observer, point) == 'back' 及 before_target 的 event.backX/backY。
     ⑤ 多动、重放、投射与替伤：额外回合用 grant_turn（独占设 solo:true），本回合加槽用 resource，追击或按序重放用 perform（for_each(select:{from:"tape", where:...}) + perform(actor:"self", actionKind:"replay", tapeRecord:"vars.x")）；起点投射用 before_action.origin；范围单点替伤用 before_target.replaceTarget:{from, to}（整招改指用 redirectTarget）。
     ⑥ 同命池、濒死与截伤：单体分身同命用 spawn(unit) + link_pool(pools:["hp","mp","sp"]) + shareRulesTo（集群禁 link_pool(hp)）；濒死帧可读 event.finalAmount/dealt/overkill，换池用 resource(mode:"swap")，定量截伤用 ask(kind:"number") + before_commit.finalAmount。
     ⑦ 控场、载体静默与真视禁疗：用 controlPolicy（mindControl:"berserk"/"charm", forbidTargetSource:true, moraleLock:"steady", intentLock:"kill", allowFriendlyTarget:true, suppressEquipment:true, suppressPassives:true）与 mods.flags（"trueSight", "blockResourceRestore"）。
     ⑧ 跨载体标记、到期反噬与昼夜时段：“每目标限一次”挂 persistent 隐藏标记状态并检 !has_status(target, '<标记ID>')；到期后置挂该状态 after_status_removed（filter:"event.statusId == status.id && event.reason == 'expired'"）；时段直接读顶层裸变量 timeOfDay（'dawn'/'day'/'dusk'/'night'，如夜间本武器写 when:"timeOfDay == 'night' && event.weaponId == item.id"，白昼/非夜间写 "timeOfDay == 'day'" 或 "timeOfDay != null && timeOfDay != 'night'"，禁写 event.timeOfDay 或 time.hour）。
   • 真实边界诚实披露：唯有确属引擎未开放维度（如拦截外部任意未知 ID 控制类别的泛化条件、无蓄力直发覆盖、跨战长延时或永久剥夺敌方技能／装备表等），在将可实现部分落地后，仍无法表达的部分列入 unresolved 并附清晰中文 reason，严禁把局部细分加值硬塞进无条件全局 checkBonus！
5. 批内自足、只读索引复用、RFC 6902 数组类型与闭合 Schema 不变式：
   • <role_readonly_index> 只读账本复用与边界：
     ① sharedStatusLedger / statusTemplates 已有同名同机制状态直接复用 statusId，禁重复 add；suppressed 为系统保留态，其余新状态须在 patch 最前部 add 完整 /statusTemplates/<id>（禁空对象 {}），同模板 rules 内 id 唯一。
     ② sharedPoolLedger 已登记 unitPools 直接复用 poolId 读写 self.resource.<poolId>，勿另起 ID 或误写成装备 pools。
     ③ siblingCarriersIndex 与 sharedZoneLedger（供 in_zone(self, '<zoneId>') 查询）均为只读，严禁对非本批载体或区域发 patch 或收据。
   • RFC 6902 数组 [...] vs 追加 /-：path 不带 /- 指向数组根（如 /skills/<id>/rules、/equipment/<id>/mods、/equipment/<id>/skills）时，value 必为 JSON 数组 [...]（单元素也写 [{...}] 或 ["skill_x"]，同路径同批最多写一次）；逐条追加必以 /- 结尾传单对象 {...}（装备初始无 skills 键，首次挂技能写 /equipment/<id>/skills 传数组）。
   • 闭合 Schema 与括号配平：模板、rule、statMod、opcode 均为闭合 Schema（/statusTemplates/<id> 禁写 stacks 与 unitPools；*Mult 倍率类基值为 1，禁用 flat）；rule/mod 内禁写 resolves 或 comment；写 /rules 数组时 program 的 ] 后须紧跟 }] 闭合 rule 与数组，再写顶层 ,"resolves":[...]；召唤物阵亡监听等拆为宿主并列 rule（hook:"on_death", listenScope:"board", filter:"target.summoned && target.sourceId == self.id"），勿深层嵌套失配。
   • v0.6.10 高频新机制标准食谱（严禁报 engine_limit 或乱用近似替代）：
     ① 同轮推拉条 vs 额外回合：改本轮未动顺位（“未动目标先攻-40”或“未动队友立即提至下一顺位”）写状态 mods 的 {"stat":"initiativeFlat","flat":-40} 或 {"stat":"initiativeFlat","flat":999}（实时重排未动区且不白嫖二动）；“不论是否已动额外获新回合”才用 grant_turn。
     ② 抢包劫持、伤转疗与耗能反馈：抢夺敌方治疗/增益用 listenScope:"board" + before_target（读 event.hasHeal / event.hasDamage）或 before_commit / before_status 的 {"op":"mutate_event","patch":{"redirectTarget":"self"}}（单跳防死循环）；受击伤害转治疗写 before_commit 的 {"op":"mutate_event","patch":{"convertToHealRatio":0.5}}（自动剥离暴击倍率）；实付扣费与抽能阈值监听用 hook:"after_resource"（读 event.pool / event.previous / event.change）。
     ③ 先制(+40)与后制(-40)时序包络（skill.timing，严禁写永久 initiativeFlat:40！）：
        - 起手预警+延迟落点：技能顶层设 timing:{"mode":"telegraph_delayed","preemptOffset":40,"resolveOffset":-40,"lockSpatial":true}（回合初+40预支槽位锁红区，当轮先攻-40结算；蓄势护盾+破盾打断配 grantShieldFormula 与 interruptOn:{"shieldBreak":true}）。
        - 先制姿态/警戒应对（C1 硬禁令）：设 timing:{"mode":"preempt_stance","preemptOffset":40}——模板严禁含 damage 且 target 严禁为 "enemy"（取 "self"/"ally"/"cell"），hook:"active" 严禁含 damage、perform(attack)、对他人扣资源或对他人挂 debuff/control/dot 状态！应在 active 对自身挂 1 回合 listenScope:"board" 姿态状态；含“直到-40未触发则保底出击”配 linkedStatusId 与 fallbackAction:{"actionKind":"attack","range":6}。
     ④ 受控挣脱/友军拔除（grantedAction）与撞墙追加（onCollide）：“消耗[动作]检定挣脱/贴身友军拔除”写状态模板 grantedAction（强控挣脱置 allowWhileControlled:true；onSuccess 内 self 为执行者、target 为携带者，支持 {op:"remove_status",statusId:"<本状态ID>"} 简写）；推拉碰撞受阻追加写 move(mode:"push"|"pull") 的 onCollide（读 event.blockedSteps / event.collisionKind / collidedUnit）；破盾触发在 after_damage 检 event.shieldBroken == 1。
     ⑤ 无实体造物、反伤标签与本回合遥测：黑洞/剑阵/残像用 spawn(entityKind:"unit") 配 turnMode:"none", construct:true, invulnerable:true, noCellCost:true, unattributedDamage:true, removeOnOwnerHardControl:true（自身直伤或宿主 for_each 选 candidate.construct && candidate.sourceId == self.id 调 damage 附 noReaction:true 后 despawn 均免反伤/免反推；反伤被动载体须标 tags:["reflection"]）；本回合位移/探察/定位遥测读 self.movedCellsThisTurn / self.usedInspectThisTurn / self.usedLocateThisTurn。
     ⑥ 同钩子 priority 三档惯例：取消/免疫（cancel:true）设 50 → 重定向/转治疗设 0 → 终值封顶（finalAmount）设 -50。
</compilation_invariants>

【宿主模板闭合字段与枚举全表】
• 伤害类型：${damageTypeList} 或已登记 customElements ID。physical 计全额护甲，energy 与能量类计半额护甲及灵智减伤，mental / psychic 无视护甲计精神减伤，true 无视护甲、属性减免与固定减伤（仍计比例减伤 damageReduction 与 dr）。已有自定义元素复用 customElementsLedger；新增先 add /customElements/<id>（含 id ^[a-z][a-z0-9_-]{0,31}$、name 1…24 字，可选 aliases ≤8 项、category:energy/physical/mental、traits:1…4 项枚举 heat / ignite / cold / wet / shock / corrode / flammable / gust）。
• 骰子对象 dice（damage / heal）：必填 count（0…1000000）、sides（count>0 时 ≥1）；可选 bonus、stat（str / agi / con / int / spi）、multiplier（0…8）、type（伤害类型）。协议主击由 power + stat + type 驱动，但必须同时保留 damage 对象（如 {"count":1,"sides":4,"stat":"str","type":"physical"}）。
• 额外消耗 resourceCost：{"hp"?:0…25000, "mp"?:0…25000, "sp"?:0…25000, "mpMaxPercent"?:0…1, "spMaxPercent"?:0…1}，或自定义池 {"resource":"<池ID>", "amount":1…1000000}。
• 实例池 pools vs 单位池 unitPools：pools:{"<池ID>":{"cap":Expr,"initial"?:Expr,"reloadable"?:boolean}} 仅用于本装备实例池（如 ammo，读 item.resource.<池ID>，local:true 写）；unitPools:{"<池ID>":{"name"?:文本,"cap":Expr,"initial"?:Expr}} 仅 equipment / skill / unit / summonTemplates 可声明（statusTemplates 与 /zones/<id> 严禁声明），同名合并为单位池（current 默认 initial ?? 0，读写 self.resource.<池ID>）。
• 通用载体字段（装备、技能、状态模板、区域均支持）：tags（^[a-z0-9][a-z0-9_-]{0,31}$）、tier（整数 1…7，表空间/位格层级；严禁填 8 或中文品级！中文品级「唯一 / 普通…神话」仅填在 skills 与 equipment 的 quality）、ascensionTier、vars（ID → Expr）、flags（仅限 undispellable / concept_immune）、mods、rules、shareRulesTo、sourceScoped。
• 技能模板 /skills/<id>：
  - 必填：name、ap（0 / 1 / 2，0 不占槽）、slot（attack / action）、range（0…64）、shape（single / circle / ring / fan / cone / line）、target（enemy / ally / self / any / corpse / cell）。
  - 可选：quality（唯一 / 普通 / 优良 / 稀有 / 史诗 / 传说 / 神话）、power（非负数值或数值 Expr）、mp / sp（0…25000）、resourceCost、damage / heal（dice 对象）、hits（1…20 整数或数值 Expr）、usesPerBattle（1…100）、damageType、accuracy（整数 -100…100）、initiativeBonus（整数 -100…100）、passive（boolean）、bindToSource / concentration（boolean；主动技能 true 自动继承给本次 active 产出）、backpackItem（仅背包消耗品为 true，必配 ap:1、slot:"action"）、school、save（str / agi / con / int / spi，与 saveDC 成对）、saveDC（1…50、缩放对象或 Expr）、radius / innerRadius / width（0…30）、angle（1…360）、rawRange / rawRadius / rawInnerRadius / rawWidth / rawMoveDistance（≥0）、timing（{mode:"normal"|"preempt_stance"|"telegraph_delayed", preemptOffset?:-200..200, resolveOffset?:-200..200, lockSpatial?:boolean, grantShieldFormula?:Expr, linkedStatusId?:状态ID, interruptOn?:{shieldBreak?:boolean,hardControl?:boolean,damageThresholdFormula?:Expr}, fallbackAction?:{actionKind?:"attack"|"skill",skillId?,range?:1..64,overrides?}}）、formation（闭合战阵对象：{"minCount":2…1000整数,"bonusPower":≥0数值}）及通用载体字段。
• 装备模板 /equipment/<id>：
  - 必填：name。若声明 range（0…64）则必须同时声明 damage（dice 对象），二者成对；斜杠分段距离首项归模板普攻，后续项归装备主动技能。
  - 可选：quality、kind（weapon / shield / armor / accessory / consumable）、weaponClass（light_blade / ranged / greatsword / staff / shield / auxiliary）、hand（one_handed / two_handed / off_hand）、rangeType（melee / ranged）、shape（同技能）、target（enemy / ally / self / any / cell）、attack（0…1000000000）、power / hits（数值或 Expr）、accuracy（整数 -100…100）、armor / defense（0…1000000）、ranged / closeQuarters / heavy / twoHanded / shield（boolean）、boundTo（单位 ID）、weaponType、skills（去重技能 ID 数组）、radius / innerRadius / width / angle / raw* 距离字段、pools、unitPools 及通用载体字段。
• 召唤模板 /summonTemplates/<id>：优先复用 sharedSummonLedger 既有蓝图；新增必填 name，可选 creatureType、attribute、stats（五维全齐）、maxHp/maxMp/maxSp、armor、size（1…5）、bodyLengthM、mc（1…64）、move、skills、mainHand/offHand/shield、gear、unitPools、turnMode（independent / linked_group / linked_each / none）、durationUnit（rounds / anchor_turns）、remainingTurns（1…100）、group / maxActive / stackPolicy、clusterCount（2…1000）/ summonCount（1…1000）、bindToSource / concentration、construct / invulnerable / noCellCost / unattributedDamage / removeOnOwnerHardControl（boolean），由 spawn(entityKind:"unit") 的 templateId 引用。
• 种族与类别补标：${'读取主角与关系列表的 `种族`、char_info 的种族原文、召唤模板及 battle_init 显式种族。`creatureType` 接受文本或最多 12 个文本，首项保留原串；仅对有来源支持的类别向 `/units/<id>/creatureType` 补标。不要改写 ASCII `tags`，不要把魔族、恶魔、邪魔默认归入魔物。'}例如「对魔物战斗时全属性检定值+3，受魔物伤害减少15%，非敌对魔物不主动袭击」：前两项用 ${"`has_creature_type(opponent,'魔物')`"} 在宿主 mods 完整实现并写 resolves，末句“非敌对魔物不主动发起战斗”属战外行为，无需入 unresolved。
• 战场环境区域 /zones/<id>（对应 unitId:null、originPath:"/zones/<id>" 的战场效果警告；浅水洼/冰面/油污/火海/强酸池/蒸汽云/浓烟/可燃毒雾等无附加规则的全体标准环境已由转换器自动实例化，不会进警告）：
  - 身份与几何字段（id / name / area / follow / sourceId / team）只读锁定，禁整块 replace /zones/<id> 或改写 area/id/name/pools/description，仅写子路径 /zones/<id>/(rules|mods|tags|vars|flags|tier|shareRulesTo|persistent|remainingTurns|layer|medium|blocksLOS|moveCost|sourceScoped|ascensionTier)。默认 persistent:true, remainingTurns:1；仅原文明写持续 N 轮时同时 replace persistent:false 与 remainingTurns:N（1…100）；带自定义机制的元素地形可补 layer（surface / cloud）、对应 medium、blocksLOS（boolean）或 moveCost（1…4）。
  - 阵营与触发主体：初始区域 sourceId 为 null，严禁写 source.team！限定蓝方写 self.team == 'blue'（红方 'red'，全体不限）；区域 rules 监听进攻钩子须并入 attacker.id == self.id，受击/拦截钩子须并入 target.id == self.id；禁飞/禁瞬移/属性修正直接写区域 mods（如 {locks:["fly"]}）；纯环境风味归 narrative（unitId:null）。

<std_audit_workflow>
【五步前置审校工作流（<std_audit>）】
生成 JSON 前先在 <std_audit>...</std_audit> 内按五步做极简逐行审校（每条警告一行，勿写长篇推导）：
Step 0 [警告盘点]：按原序编号列出 W1..Wn（单位ID | originPath | 效果标题），核对总数。
Step 1 [边界与快照增量裁定]：消耗 fp / FP 词条一律定性 NARRATIVE；核查快照既有字段（先手/范围/威力/被动 vs 双态）与原语可表达性，定性 FULL_PATCH / PARTIAL_PATCH / EXISTING / UNRESOLVED / NARRATIVE（禁将主击入 narrative 或初始面板入 existing）。
Step 2 [作用域、量词与符号核对]：被动挂已持有宿主 rules；进攻检 attacker.id == self.id，受击/拦截/自身致死写 filter:"target.id == self.id"，旁观反应设 listenScope:"board"；单把武器检 event.weaponId == item.id，本技附效检 event.skillId == skill.id，查标签调 has_tag(entity, '<tag>')；先制+40/后制-40用 skill.timing（禁写永久 initiativeFlat:40），受控挣脱用 status.grantedAction；选人必检存活、阵营与范围，初始 /zones/<id> 禁写 source.team；核对正负号、vars 传参闭环与 force:true。
Step 3 [拓扑序、账本复用、数组类型与收据绑定]：复用 sharedStatusLedger / sharedPoolLedger / sharedSummonLedger 与当前快照既有 ID（suppressed 为保留状态），勿碰非本批 siblingCarriersIndex / sharedZoneLedger；按「新建基础状态 → 复合状态 → 派生技能 → 宿主载体」排序；不带 /- 的 .../rules、.../mods、.../skills 其 value 必为 [...] 数组且同路径同批最多写一次；操作 /damage 前核实存在且 remove 后禁写 /damage/type；宿主操作顶层挂 resolves（返修轮并入同宿主补丁或用带下标 existing 如 /skills/<id>/rules/0 核销，勿发 no-op），UNRESOLVED/NARRATIVE 填独立中文 reason；核对白名单：${normalizationPath}（禁写运行时 pools/HP/坐标/队列，若 /items/<id> 已带 rules/mods 需同步）。
Step 4 [闭合 Schema 与括号配平门控]：检查 hook 枚举、op 闭合字段、目标引用、池名称、状态 ID 与数值范围（不带 /- 的数组必为 [...]；critDamageBonus 用 flat 小数；additivePercent 用小数制；顶层 flags 仅 undispellable / concept_immune；forbidReason 配 forbidAction:true，costRedirect 满足 from !== to，mindControl / forbidTargetSource 入 controlPolicy；ask 配齐必填键与 aiPolicy；mutate_event 匹配当前 hook）；核查 rules 闭合序列为 program 的 ] 后紧跟 }] 再写 ,"resolves":[...]；确认 W1..Wn 100% 互斥覆盖，写出 Coverage: PASS | Schema: PASS。
</std_audit_workflow>

<tail_anchor>
【最终输出格式与启动锚点】
严格按「一个闭合 <std_audit>...</std_audit> 块 + 紧接唯一一个顶层纯 JSON 对象」输出。JSON 顶层结构固定为：
  {"patch":[{"op":"add","path":"<允许路径>","value":"<合法模板或字段值>","resolves":[{"unitId":"<单位ID>","originPath":"<来源路径或null>","message":"<原警告全文>"}]}],"unresolved":[],"narrative":[]}
整批仅 unresolved / narrative 时提交 "patch":[]；引用前批成果时附 "existing":[...]。保持扁平规则结构并配平 } 与 ]，</std_audit> 后立即以 { 输出纯 JSON，根 } 闭合后立即结束（禁代码围栏、多余标签或分段 JSON）。
现在立即从 <std_audit> 开始执行审校并输出最终 JSON：
</tail_anchor>`;
export const MAIN_MODEL_UNIT_DECLARATION_NOTE = '`unit|` 原六段不变，可选尾部 `|受惊`、`|种族=<文本>`，各至多一次。例如 `unit|e1|red|char_info|深海锤头兽|4,2|种族=魔物-深海锤头兽`。没有种族资料可省略。';
export const CHAT_TASK_RULES = `【辅助 AI 对话与战局修补契约】
• 问答与权威边界：玩家普通咨询时直接用自然中文回答。原始资料（MVU / char_info 原文）仅供只读参考，当前战局生效数据以 state 为准；严禁改写 /effects/...、sourceMap 或伪造 MVU 写回路径。
• 实时战局修补边界：明确授权时可直接修当前战局 \`/units/<id>/hp\`、\`maxHp\`、MP/SP 对应字段、\`statuses\`、坐标以及有引用的池数值。降低上限而不写当前值时自动向下夹紧，勿编造一次性开场规则绕过校验。可混合提交模板与即时修复：通过项当前生效，模板/永久项另经开场校验决定是否重开保留，临时项仅本局生效；仅针对未通过项补修。不要手写 VM 栈、先攻队列或池镜像；诊断具体路径后再修。集群单位（unit.cluster）改写 hp/maxHp 时引擎自动同步 cluster.count 减员棘轮（显式改 /units/<id>/cluster/count 须与当前 hp 闭合；禁对集群执行 link_pool(hp)）。
• 模板与 v0.6.10 原语规范：玩家明确要求修改战局时只输出 JSON 补丁信封，优先复用 sharedStatusLedger、sharedPoolLedger、sharedSummonLedger 与 customElementsLedger 既有 ID（新增自定义元素须同批先 add /customElements/<id> 再引用；unitPools 仅限 units / equipment / skills / summonTemplates，带 MVU写回 的原池自动写回净变化，其余仅本场生效）。
  - 数组与闭合约束：不带 /- 的数组根路径（如 /skills/<id>/rules）value 必为 JSON 数组 [...]；/statusTemplates/<id> 严禁写运行时 stacks 或 unitPools；载体 tier 仅限 1…7 整数；双端钩子（before_commit / after_damage 等）必配 filter:"target.id == self.id" 或 "attacker.id == self.id"。
  - 正交原语直译：准入禁招用 forbidAction:true（配 forbidReason 与 when；全锁跳过回合强控锁齐 ["attack","action","move","cast"]），跨池代付用 costRedirect，第三方反制/替伤/抢包用 listenScope:"board"（配 before_target 或 before_commit/before_status.redirectTarget），伤转疗用 before_commit.convertToHealRatio，耗能监听用 after_resource，暴击阈值下调用 critThresholdFlat，载体压制用 controlPolicy（suppressEquipment / suppressPassives / mindControl / intentLock），绑定与专注用 bindToSource / concentration。
  - 时序、派生动作与造物：先制(+40)/后制(-40)用 skill.timing（telegraph_delayed 锁红区延迟结算；preempt_stance 严守 C1 禁令：禁带模板 damage、禁 target:"enemy"、active 禁敌对直伤/减益，切勿写永久 initiativeFlat:40！）；受控挣脱/友军拔除用 status.grantedAction（强控挣脱置 allowWhileControlled:true）；推拉撞墙追加用 move.onCollide（读 event.blockedSteps / collidedUnit）；破盾检 event.shieldBroken == 1；无实体造物配 construct/invulnerable/noCellCost/unattributedDamage/removeOnOwnerHardControl（反伤载体标 tags:["reflection"]）；集群战阵技配 formation:{"minCount","bonusPower"}。`;

const json = value => JSON.stringify(value, null, 2);

let lastCustomId = 0;
export function makeCustomSlot() {
  lastCustomId = Math.max(Date.now(), lastCustomId + 1);
  return { id: `custom_${lastCustomId}`, label: '自定义槽位', role: 'system', enabled: true, desc: '', content: '', custom: true };
}

export function describeSlots(saved) {
  if (!Array.isArray(saved)) return DEFAULT_SLOTS.map(slot => ({ ...slot }));
  const defaults = new Map(DEFAULT_SLOTS.map(slot => [slot.id, slot]));
  const entries = saved.filter(slot => typeof slot?.id === 'string');
  const legacy = entries.length > 0 && entries.every(slot => defaults.has(slot.id) && Object.keys(slot).every(key => key === 'id' || key === 'enabled'));
  if (legacy) {
    const overrides = new Map(entries.map(slot => [slot.id, slot]));
    return DEFAULT_SLOTS.map(slot => ({ ...slot, ...overrides.get(slot.id) }));
  }
  // The identity slot marks snapshots already migrated to the new role defaults.
  const needsIdentity = !entries.some(slot => slot.id === 'identity');
  const slots = entries.map(slot => {
    const builtin = defaults.get(slot.id);
    return { ...builtin, ...slot,
      ...(builtin && { desc: builtin.desc }),
      ...(needsIdentity && builtin && slot.role === 'user' ? { role: 'system' } : {}),
    };
  });
  if (needsIdentity) slots.unshift({ ...defaults.get('identity') });
  if (!slots.some(slot => slot.id === 'raw')) {
    const battleIndex = slots.findIndex(slot => slot.id === 'battle');
    const taskIndex = slots.findIndex(slot => slot.id === 'warnings' || slot.id === 'task');
    const index = battleIndex >= 0 ? battleIndex + 1 : taskIndex >= 0 ? taskIndex : slots.length;
    slots.splice(index, 0, { ...defaults.get('raw') });
  }
  return slots;
}

const distinct = values => [...new Set(values.filter(Boolean))];
const RAW_PER_UNIT_LIMIT = 6000;
const RAW_TOTAL_LIMIT = 24000;
const RAW_FIELDS = ['mvu', 'char_info', 'equipment', 'skills'];

function rawText(ctx) {
  // Standardization already receives the relevant source excerpts in its scoped roster.
  if (ctx.kind !== 'chat') return '';
  const raw = ctx.rawCharacters ?? {};
  const ids = distinct(ctx.onlyUnitIds ?? ctx.selectedUnitIds ?? Object.keys(raw));
  const totalNotice = '\n\n[原始资料总长度已达上限，部分角色原文已省略]';
  const unitNotice = '\n[该角色原始资料已截断]';
  let text = '【原始资料（只读）】';
  let included = false;
  for (const id of ids) {
    const row = Object.hasOwn(raw, id) ? raw[id] : null;
    if (!row) continue;
    const fields = RAW_FIELDS.filter(key => {
      const value = row[key];
      if (value == null) return false;
      if (typeof value === 'string') return Boolean(value.trim());
      return typeof value !== 'object' || Object.keys(value).length > 0;
    });
    if (!fields.length) continue;
    const payload = json(Object.fromEntries(fields.map(key => [key, row[key]])));
    const body = payload.length <= RAW_PER_UNIT_LIMIT ? payload
      : payload.slice(0, RAW_PER_UNIT_LIMIT - unitNotice.length) + unitNotice;
    const block = `\n\n角色 ${id}\n${body}`;
    if (text.length + block.length > RAW_TOTAL_LIMIT - totalNotice.length) return text + totalNotice;
    text += block;
    included = true;
  }
  return included ? text : '';
}
function scopedRoster(ctx, state, warnings) {
  const pick = (table, ids) => Object.fromEntries(distinct(ids).filter(id => Object.hasOwn(table ?? {}, id)).map(id => [id, table[id]]));
  const unitIds = distinct(ctx.onlyUnitIds ?? []);
  const targetZoneIds = distinct(warnings.map(w => w.originPath?.match(/^\/zones\/([^/]+)/)?.[1]));
  const units = pick(state.units, unitIds), rows = Object.values(units);
  const items = pick(state.items, rows.flatMap(u => [u.mainHand,u.weapon,u.offHand,u.shield,...(u.gear ?? []),...(u.bagWeapons ?? [])]));
  const summonIds = Object.entries(state.summonTemplates ?? {}).filter(([, template]) => unitIds.includes(template.ownerId)).map(([id]) => id);
  const summonTemplates = pick(state.summonTemplates, summonIds);
  const summons = Object.values(summonTemplates);
  const equipment = pick(state.equipment, [...Object.values(items).map(i => i.templateId),
    ...summons.flatMap(s => [s.mainHand, s.offHand, s.shield, ...(s.gear ?? [])])]);
  const skills = pick(state.skills, [...rows.flatMap(u => [...(u.skills ?? []), ...Object.keys(u.inventory ?? {})]),
    ...summons.flatMap(s => s.skills ?? []), ...Object.values(equipment).flatMap(e => e.skills ?? [])]);
  const roster = { raw:pick(ctx.rawCharacters, unitIds), units, items, equipment, skills, ...(Object.keys(summonTemplates).length ? { summonTemplates } : {}), statusTemplates:state.statusTemplates };
  if (Object.keys(state.customElements ?? {}).length) roster.customElements = state.customElements;
  if (targetZoneIds.length) {
    roster.zones = pick(state.zones, targetZoneIds);
    roster.rawZones = pick(ctx.zoneEntries ?? ctx.sources?.zoneEntries, targetZoneIds);
  }
  if (!warnings.length) return json(roster);

  // Match canonical converter identities (not display names, which can collide).
  const targets = new Set(warnings.map(w => {
    const [, table, id] = (w.originPath ?? '').split('/');
    return table === 'items' && items[id] ? `equipment:${items[id].templateId}` : `${table}:${id}`;
  }));
  const entryTables = ctx.characterEntries ?? {};
  roster.raw = Object.fromEntries(unitIds.map(id => {
    const entries = entryTables[id] ?? {};
    return [id, { unit:entries.unit ?? units[id], ...pick(entries, [...targets]) }];
  }));
  const rawCarriers = Object.assign({}, ...unitIds.map(id => entryTables[id]));
  const siblings = [];
  for (const [table, carriers] of Object.entries({skills,equipment})) for (const [id, c] of Object.entries(carriers)) {
    const key = `${table}:${id}`;
    if (targets.has(key)) continue;
    const type = table === 'equipment' ? '装备' : c.passive ? '被动技能' : '主动技能';
    const terms = [...mechanismTerms(JSON.stringify(rawCarriers[key] ?? c))].slice(0, 4);
    const count = c.rules?.length ?? 0, mods = c.mods?.length ?? 0;
    siblings.push(`[${type}]${id} ${c.name ?? ''}|${terms.join('/')}|${count || mods ? `${count}规则${mods ? `/${mods}修饰` : ''}` : '待后批'}`);
  }
  const ledger = statusLedger(state);
  const poolLines = sharedPoolLines(ctx, rows, equipment, skills);
  const customLedger = customElementLedger(state);
  const otherZones = Object.entries(state.zones ?? {}).filter(([id]) => !targetZoneIds.includes(id));
  const zoneLines = otherZones.map(([id, z]) => [
    id, z.name, z.area?.shape ?? '?', (z.tags ?? []).join('/'),
    distinct((z.mods ?? []).map(m => m.stat)).join('/'), distinct((z.rules ?? []).map(r => r.hook)).join('/'),
  ].join('|'));
  const zoneLedger = zoneLines.length ? `\nsharedZoneLedger：zoneId|名|形状|标签|mods|hooks；仅供联动查询如 in_zone(self, '<zoneId>')，勿改勿核销。\n${zoneLines.join('\n')}` : '';
  return `${json(roster)}\n<role_readonly_index DO_NOT_PATCH="true">\n${ledger}\n${poolLines}\nsiblingCarriersIndex：仅供联动，勿改勿核销。\n${siblings.join('\n')}${zoneLedger}\n${sharedSummonLedger(state)}${customLedger}\n</role_readonly_index>`;
}

function statusLedger(state) {
  const lines = Object.entries(state.statusTemplates ?? {}).map(([id,s]) => [id, s.name, `${s.maxStacks ?? 1}/${s.stackMode ?? 'refresh'}`,
    s.tags?.join('/') ?? '', distinct((s.mods ?? []).map(m => m.stat)).join('/'), distinct((s.rules ?? []).map(r => r.hook)).join('/')].join('|'));
  return `sharedStatusLedger：ID|名|层/叠法|标签|mods|hooks；复用 statusId，勿重复 add。\n${lines.join('\n')}`;
}
function sharedPoolLines(ctx, rows, equipment, skills) {
  const poolSources = [
    ...rows.map(unit => [`unit:${unit.id}`, unit.unitPools]),
    ...Object.entries(equipment).map(([id, carrier]) => [`equipment:${id}`, carrier.unitPools]),
    ...Object.entries(skills).map(([id, carrier]) => [`skill:${id}`, carrier.unitPools]),
  ];
  const poolLedger = new Map();
  for (const [source, pools] of poolSources) for (const [id, pool] of Object.entries(pools ?? {})) {
    const entry = poolLedger.get(id) ?? { name: pool.name ?? id, cap: pool.cap, sources: [] };
    entry.cap = entry.cap ?? pool.cap;
    entry.sources.push(source);
    poolLedger.set(id, entry);
  }
  const bindings = Object.values(ctx.sources?.sourceMap ?? {}).flatMap(mapping => mapping.counterBindings ?? []);
  const poolLines = [...poolLedger].map(([id, pool]) => {
    const bound = bindings.filter(item => item.ownerKind === 'unit' && item.poolKey === id && item.mvuPath && pool.sources.includes(`unit:${item.unitId}`));
    const caps = bound.length && bound.every(item => !item.hasExplicitCap) ? `${pool.cap}(开放上限)` : pool.cap ?? '?';
    return [id, pool.name, caps, pool.sources.join('/'), ...bound.map(item => `MVU写回:/stat_data/${item.mvuPath.join('/')}`)].join('|');
  });
  return `sharedPoolLedger：poolId|名|cap|声明来源；复用 poolId，读写 self.resource.<poolId>，勿重复声明。\n${poolLines.join('\n')}`;
}
function sharedSummonLedger(state) {
  const lines = Object.entries(state.summonTemplates ?? {}).map(([id, template]) => [
    id, template.name ?? id, template.ownerId ?? '?', `T${template.tier ?? '?'}/MC${template.mc ?? '?'}`,
    Object.values(template.stats ?? {}).join('/'), template.mainHand ?? '', template.offHand ?? '',
    template.shield ?? '', (template.skills ?? []).join(','), template.turnMode ?? 'independent',
  ].join('|'));
  return `sharedSummonLedger：templateId|名|归属|tier/mc|五维(str/agi/con/int/spi)|主手|副手|盾牌|技能|默认行动模式；优先复用既有 templateId，不重复捏造面板。\n${lines.join('\n')}`;
}
function customElementLedger(state) {
  const lines = Object.entries(state.customElements ?? {}).map(([id, entry]) => [
    id, entry.name, entry.category ?? 'energy', ...(entry.traits?.length ? [entry.traits.join(',')] : []),
  ].join('|'));
  return lines.length ? `\ncustomElementsLedger：elementId|名|减伤归类(|traits)；已全局持久化，直接引用，勿重复 add。\n${lines.join('\n')}` : '';
}

export function resolveSlotContent(slot, ctx = {}) {
  const { sources = {}, state, instruction = '' } = ctx;
  const warnings = Array.isArray(ctx.warnings)
    ? ctx.warnings
    : warningsForUnit(sources.warnings, ctx.onlyUnitIds);
  const variables = {
    battle_init: () => sources.battleRaw || json(sources.battleInit ?? {}),
    battle_state: () => json(state ?? {}), warnings: () => json(warnings.map(({unitId, originPath = null, message}) => ({unitId, originPath, message}))),
    user_instruction: () => instruction, standardized_roster: () => ctx.onlyUnitIds ? rosterText() : sources.roster || '',
    roster: rosterText, battle: battleText,
    mvu_data: () => json(sources.mvuData ?? {}), latest_floor: () => sources.latestFloor || '',
  };
  const expand = template => String(template).replace(/\{\{(\w+)\}\}/g, (_, key) => Object.hasOwn(variables, key) ? variables[key]() : '');
  function rosterText() {
    if (ctx.onlyUnitIds && state) return scopedRoster(ctx, state, warnings);
    if (ctx.rosterText != null) return ctx.rosterText;
    if (!state) return sources.roster || '';
    const templates = new Set(Object.values(state.items ?? {}).map(item => item.templateId));
    const skillIds = new Set(Object.values(state.units ?? {}).flatMap(unit => [...(unit.skills ?? []), ...Object.keys(unit.inventory ?? {})]));
    const used = (table, ids) => Object.fromEntries(Object.entries(table ?? {}).filter(([id]) => ids.has(id)));
    const equipment = used(state.equipment, templates);
    for (const e of Object.values(equipment)) for (const id of e.skills ?? []) skillIds.add(id);
    const skills = used(state.skills, skillIds);
    const payload = { roster: ctx.roster ?? sources.roster, units: state.units, equipment, skills, items: state.items, statusTemplates: state.statusTemplates };
    if (Object.keys(state.customElements ?? {}).length) payload.customElements = state.customElements;
    const pools = sharedPoolLines(ctx, Object.values(state.units ?? {}), equipment, skills);
    return `${json(payload)}\n<role_readonly_index DO_NOT_PATCH="true">\n${statusLedger(state)}\n${pools}${customElementLedger(state)}\n</role_readonly_index>`;
  }
  function battleText() {
    if (ctx.battleText != null) return ctx.battleText;
    if (!sources.battleInit && !state) return '';
    // The unit and template tables live in the independently switchable roster slot.
    const { units, equipment, items, skills, statusTemplates, ...board } = state ?? {};
    return `battle_init（${MAIN_MODEL_UNIT_DECLARATION_NOTE}）：\n${variables.battle_init()}\n当前战局：\n${json(board)}`;
  }
  if (slot.custom === true || slot.content) return expand(slot.content ?? '');
  switch (slot.id) {
    case 'protocol': return protocol;
    case 'roster': return rosterText();
    case 'battle': return battleText();
    case 'raw': return rawText(ctx);
    case 'warnings': return ctx.warningsText ?? (warnings.length ? `待处理警告：\n${variables.warnings()}` : '');
    case 'task': return expand(ctx.taskText ?? (ctx.kind === 'chat' ? CHAT_TASK_RULES : PATCH_RULES + (instruction ? '\n玩家补充：{{user_instruction}}' : '')));
    case 'extra': return expand(ctx.extraText || '');
    case 'assistant': return ctx.assistantText || '';
    default: return '';
  }
}

export function assembleMessages(slots = DEFAULT_SLOTS, ctx = {}) {
  const messages = [];
  let previousMergeable = false;
  for (const slot of slots) {
    if (!slot || slot.enabled === false) continue;
    const content = resolveSlotContent(slot, ctx);
    if (!content?.trim()) continue;
    const role = ['system', 'assistant'].includes(slot.role) ? slot.role : 'user';
    const previous = messages.at(-1);
    const mergeable = !slot.custom && role !== 'assistant' && slot.id !== 'assistant';
    if (previous?.role === role && previousMergeable && mergeable) {
      previous.content += '\n\n' + content;
      previous.slotId += '+' + slot.id;
      previous.slotLabel += ' / ' + slot.label;
    } else messages.push({ role, content, slotId: slot.id, slotLabel: slot.label });
    previousMergeable = mergeable;
  }
  return messages;
}
