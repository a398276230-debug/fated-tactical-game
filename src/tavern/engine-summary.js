// The auxiliary model needs the editable contract, not the engine's arithmetic.
export const PROTOCOL_RULES = `【战斗协议｜模板与规则的分工】
• 回合槽位、时序包络与跨阶压制：
  - 每回合含 1 动作槽与 1 攻击槽（ap:1 占对应 slot，ap:2 占双槽，ap:0 不占槽）；大轮按「回合初 +40 先制窗（skill.timing 预支槽位写入 precommittedSlots，主回合守恒不二动）→ 常规顺位（支持 initiativeFlat 同轮实时推拉未动区）→ -40/轮末预警冲刷」推进。
  - 开场先攻已计入面板 agi，initiativeBonus 按 slot 取最高非负值；协议模式下命中、闪避、固定先攻、暴击阈值按「正值最高 + 负值最低 + independent:true 独立项」归并（不自动叠五维），状态施加/抵抗按「通用最高 + 特定状态最高」归并。
  - 层级差自动结算 2d20 优劣势；攻方高目标 ≥2 层（ΔT≥2）时目标正闪避无效，且非唯一载体（位格<8）自动压制低阶反射规则（载体标 tags:["reflection"]）；非唯一敌对状态对高层级目标自动赋予守方 +ΔT×4 豁免抗性，ΔT≥2 时目标自动免疫强控与宽弱控。
  - 强控失能目标（锁齐 attack/action/move 或无条件 forbidAction:true）正闪避无效且受击保底勉强(0.8×)，同时消散其 removeOnOwnerHardControl:true 造物并打断预警（仅锁齐含 cast 的四槽或无条件 forbidAction:true 才跳过回合与打断专注）；疾跑(sprint)后至下回合初受击距离修正 ×1.5；反伤、分摊与受击反击由引擎自动阻断乒乓递归（禁手写未注册字段）。
• 主击、多段、范围与元素相变：
  - 常规主击须同时具备模板 power 与 damage 骰子对象（多段写 hits:N，总初始伤害均分逐段减免；范围技能按目标跨度 ΔP 自动附加 MP/SP 消耗，扣至 0 仍可释放；范围主击对 MC≥2 巨兽自动乘 MC×形状覆盖系数）。治疗写 heal；拆分伤害或附加机制才写 rules，勿重复打主击。
  - damageType 取 physical / energy / mental / true / fire / cold / lightning / thunder / acid / poison / necrotic / radiant / force / psychic 或 customElements ID（true 真实伤害无视护甲、属性减免与固定减伤，仍计比例减伤与 DR）；8 种物理特质（heat / ignite / cold / wet / shock / corrode / flammable / gust）与媒介及 wet / oiled / burning / chilled 附着相变由引擎按落点自动结算，常规技能无需手写环境检测。
  - 引擎自动结算评级、体型、高差、护甲、暴击、士气与意图（normal / function / core[核心要害] / kill / concept；范围与非敌对强制 normal，低目标 ≥2 层强制失败；攻方用 intentBonus、守方用 intentDifficulty，限核心加 when:"event.intent == 'core'"，勿混入 checkBonus，无潜行检定维度）。范围主击必中，附带效果抵抗在 DSL 写独立 check(kind:"save")。
• 同质集群（unit.cluster）与战阵（skill.formation）：
  - 集群以 ceil(hp / unitMaxHp) 单向减员棘轮同步存活数 count（普通 heal 不复活已阵亡单兵，revive/add_max 才复员扩容；禁对集群执行 link_pool(hp) 或濒死 heroicDowned）。
  - 集群普攻按兵力比执行 3/2/1 次税后尾乘（仅派发 1 次 after_hit），范围受击按覆盖系数算 N_hit（公开 event.nHit / event.casualties），单体 instantDeath 封顶扣 1*unitMaxHp；count≥3 受单体强控自动折算为阵型受扰（齐射-1保底1、移速×0.5）；集群禁用单兵战技，专属战阵技配 formation:{minCount,bonusPower}。
• 承伤通道、尺度与载体总表：
  - 受击固减用 damageReductionFlat（正值取前三），固减前比例减伤用 damageReduction（正值取前三），固减后终乘用 dr（正值取最高），独立承伤倍率用 incomingDamageMult。range 射程上限 64 格；radius / innerRadius / width 上限 30 格。
  - 装备模板 equipment 与实例 items 由 templateId 关联；单位技能与穿戴装备 skills 均对持有者生效；状态在 statusTemplates，召唤蓝图在 summonTemplates，战场区域在 zones（支持 layer:"surface"|"cloud"、medium、blocksLOS、moveCost）；持续效果可设 bindToSource 或 concentration。装备实例池读 item.resource.<池ID>，跨载体单位池在 equipment / skill / unit / summonTemplates 声明 unitPools 并以 self.resource.<池ID> 读写（复用 sharedPoolLedger，禁读 event.souls）。
• 原生动作与武器流派边界：
  - 原生支持移动、疾跑(sprint)、撤离(disengage)、纵跃(jump)、武器蘸取(dip，破防 dealt>0 附伤，挂 dipped 2 回合)、守望(overwatch)、急救(help，拉起 downed 队友)、战技(擒抱/缴械/绊摔/推撞)、探察(scan)/定位(lock_on)与反应策略(reaction_policy)；开战受惊(surprised)首轮跳动禁反应且闪避-2；致死战蓝方默认开启濒死救援(heroicDowned，首次归零锁 1 HP 入 downed 3 轮并记 wounded，勿重复自建)。
  - 持盾激活剑盾（block / shield_bash）；有主手无盾且副手 kind:"consumable" 激活同调（use_item 0 AP 不占槽执行副手 active，每战 2 次）；近战主手 heavy 或 twoHanded 激活重剑（攻势 1.5×，沉势 1.2× 且减免 15% 非真伤，无内置弹反结算，招架反击写受击规则）；纯远程单持激活射击（中远距衰减缓和 2，同格 -4，贴身免罚设 closeQuarters:true；pools.ammo 默认无局内装填，仅原文明写可装填才设 reloadable:true）；双武器副手设 hand:"off_hand" 且带 damage 激活双持追击。`;

export const ENGINE_API_SUMMARY = PROTOCOL_RULES;
