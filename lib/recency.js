/**
 * 时间衰减（recency decay）—— 2026-12-09 用户定。
 *
 * ## 用户的原话（2026-12-09）
 * 「我觉得可以按周掉，既写明时间，又根据项目实际有行动的时间来进行掉落。」
 * 「其实可以直接判定这段时间有没有写入这个项目的东西，因为你正常干活，一般都会写一下东西的。
 *   如果在这期间没干活，那段时间那些东西就不会在本项目的区间掉。」
 * 「不用只设定四个档，让它自己慢慢掉就行了。」
 * 「非本项目最高还是不要超过 0.7。」
 *
 * ## 机制
 * 1. **连续衰减，不分档**：每过一个活跃周乘一次 `weekFactor`，一直乘到下限。
 * 2. **只数「项目有行动的周」**：某一自然周里，这个项目有东西写进记忆库（created_at 落在那周），
 *    那周就算活跃周。项目停摆的周**不计**——那段记忆在那段时间**冻结**，
 *    因为项目没干活本来就轮不到用它，不是它自己的错。
 * 3. **被用到就回弹**：真的被注入/取用一次，在当前系数上 **+`bounceStep`**（默认 0.1），
 *    不是回满 —— 回满等于衰减从来没发生过。回弹有冷却（`bounceCooldownMs`，默认 6 小时），
 *    因为注入是每轮、衰减是每周，不冷却的话 `0.94 + 0.1 = 1.000` 永远掉不下去。
 * 4. **本项目 / 非本项目两个区间**：
 *      - 本项目：`[floorOwn, 1.0]`，默认 `[0.5, 1.0]`
 *      - 非本项目：`[floorOther, capOther]`，默认 `[0.3, 0.7]`
 *    非本项目的上限 0.7 就是原来那个一刀切 `projectDownweight`，现在变成天花板。
 *
 * ## 为什么**必须**存状态（三列 `decay_factor` / `decay_week` / `decay_lock`）
 *
 * 一开始的设想是纯现算、不加字段：`系数 = weekFactor ^ n`，n 从「最后一次被用」数到今天。
 * **这条路走不通**，原因是用户要的「回弹只加 0.1，不回满」——
 * 纯现算出来的系数是**派生值**，只能整个跳回 1.0，没有"当前值"可以加 0.1。
 * ⇒ 必须有一个可读可写的 `decay_factor`。
 *
 * 现在的算法分两段（`settleDecay`）：
 *   - **首次结算**（`decay_factor` 或 `decay_week` 为 NULL）：按
 *     `anchor = max(created_at, last_accessed_at)` 现算，老库迁移过来走的都是这条，不用批量回填。
 *   - **之后**：从 `decay_week` 续算到今天，`系数 *= weekFactor ^ n`。**不再看 anchor。**
 *
 * ⚠️ 所以 `last_accessed_at` 的作用只有两个：① 留痕（「遗忘曲线」一期统计）；
 *    ② **首次结算**时当 anchor。**它不负责"每次被用到就把衰减从头算"** ——
 *    那件事由 `bounceAndPersist` 的 +step 负责。（早期文档写反了，2026-12-09 审计逮到。）
 *
 * ⚠️ 还有一个坑：`bounceAndPersist` 里**必须先结算、后写 `last_accessed_at`**。
 *    反过来的话 anchor 会变成"刚刚"，`activeWeeksSince` 恒为 0，系数恒等于 1.0
 *    —— 那不是"偶尔算错"，是**衰减从来没真正算过**（2026-12-09 线上实测的 P0）。
 *
 * ## ⚠️ 已知限制：`project` / `branch` 两层**只降不升**
 *
 * 回弹（`bounceAndPersist`）只挂在「关键词命中注入」那条路上，而注入只取 **detail** 层。
 * `memory_project` 读 project/branch 时一次返回几十上百条 —— 无法判断"哪一条真的被用了"，
 * 全弹等于整层瞬间满血，那是噪声不是信号。
 *
 * ⇒ 这两层当前**只衰减、不回弹**。**这是取舍，不是漏了**
 *   （2026-12-09 审计作为 P2 提出，复核后确认保留）。
 *   将来要做，前提是能拿到"具体读了哪一条"而不是"读了这一整层"。
 *
 * ## 为什么截至时间**不含 updated_at**
 * `updated_at` 会被批量维护（改分类、回填域、修注释）整片刷新。一次全库回填
 * 就能把两千条的记忆全部"变新"，衰减直接失效。
 *
 * ## 写库只写「事实」，不写「当前窗口的显示值」
 * `settleDecay` 返回两个值：`factor`（已按本项目/非本项目钳过，给**排序**用）
 * 和 `raw`（钳位前，给**写库**用）。写库若用 `factor`，一条本项目记忆在别的项目窗口
 * 被注入一次就会被压成 0.7 并永久存进去（2026-12-09 审审计抓到的第二个 P1）。
 */

const WEEK_MS = 7 * 24 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 每条记忆**上次回弹**的时间（纯内存）。
 * 回弹必须冷却 —— 否则和衰减的时间尺度差三个数量级（见 RECENCY_DEFAULTS.bounceCooldownMs）。
 * 上限保护：条目再多也不该让这个 Map 无限涨；超了就整体清空（代价只是每人多弹一次）。
 */
const lastBounceAt = new Map()

/** 默认参数。全部可以在插件 config 里覆盖。 */
export const RECENCY_DEFAULTS = Object.freeze({
  /** 每过一个活跃周乘多少。0.94 ≈ 11 个活跃周到 0.5、19 周到 0.3 */
  weekFactor: 0.94,
  /** 本项目（当前窗口正在管的）下限 */
  floorOwn: 0.5,
  /** 非本项目下限 */
  floorOther: 0.3,
  /** 非本项目上限（= 原来的 projectDownweight） */
  capOther: 0.7,
  /**
   * 被用到一次回弹多少（**不是回满**，见 bounceDecay 的注释）。
   * 0.1：从 0.3 回满要 8 次、从 0.5 回满要 5 次 —— 衰减仍然看得出效果。
   * 0.2 的话从 0.3 回满只要 4 次，等于衰减白做。
   */
  bounceStep: 0.1,
  /**
   * 同一条记忆**多久内最多回弹一次**。
   *
   * 🛑 2026-12-09 审计 P1：`bounceStep` 和 `weekFactor` 的频率不在一个量级上。
   *    衰减是**每周** −6%（0.94），而回弹挂在**每一轮注入**上（几分钟一次）——
   *    `0.94 + 0.1 = 1.000`，「慢慢掉」对本项目**永远不会发生**，
   *    实测日志里回弹行几乎全是 `1.00→1.00`。
   *    冷却之后：衰减每轮照样结算（该掉就掉），但"加分"最多 6 小时一次，比例才对得上。
   *    用内存 Map 记，重启丢了最多多回弹一次，不影响正确性。
   */
  bounceCooldownMs: 6 * 60 * 60 * 1000,
})

/**
 * 某个时间戳落在哪一个本地自然周（周一为一周起点）。
 * @param {number} ts 毫秒时间戳
 * @returns {number} 周序号（可为负）
 */
export function weekIndex(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n)) return NaN
  const d = new Date(n)
  d.setHours(0, 0, 0, 0) // 本地零点
  const dow = (d.getDay() + 6) % 7 // 周一=0 … 周日=6
  const monday = d.getTime() - dow * DAY_MS
  // 用「本地周一」而不是 UTC 周一：中国时区 +8，用 UTC 会让本地周一凌晨算进上一周。
  // round 而不是 floor：夏令时地区的一周可能差一小时，round 能吸收掉；中国没有夏令时，等效于整除。
  return Math.round(monday / WEEK_MS)
}

/**
 * 这条记忆的「截至时间」：写进来的那一刻，或被真的用到的那一刻，取较晚的。
 * @param {{created_at?:number, last_accessed_at?:number|null}} row
 * @returns {number} 毫秒时间戳；两个都没有就返回 NaN
 */
export function anchorOf(row) {
  const a = Number(row && row.created_at)
  const b = Number(row && row.last_accessed_at)
  const ok = (x) => Number.isFinite(x) && x > 0
  if (ok(b) && ok(a)) return Math.max(a, b)
  if (ok(b)) return b
  if (ok(a)) return a
  return NaN
}

/**
 * ⚠️⚠️ **生产路径不用的两个函数：`activeWeeksSince` 和 `recencyFactor`。**
 *
 * 真正的结算走 `settleDecay`（有状态：读 `decay_factor` / `decay_week` 续算）。
 * 下面这两个是**无状态的纯函数版**，只在 `test/recency.mjs` 里用，用来验证
 * 「活跃周数怎么数」「系数怎么夹」这些算法本身对不对。
 *
 * 🛑 为什么留而不删：它们的测试覆盖有价值（21 个断言）。但**不要在新代码里调它们** ——
 *    两者的 n 口径**不同**：`activeWeeksSince` 从 anchor 那周起算，
 *    `settleDecay` 从 `decay_week` 起算。混用会让同一条记忆算出两个系数。
 *    （2026-12-09 审计 P2 指出「同一概念两套算法并存」，这里明确划界。）
 */

/**
 * 从「项目周集合」里数 (anchor, now] 之间有多少个活跃周。
 *
 * anchor 所在的**那一周不算**：那一周它刚被写进来 / 刚被用到，是新鲜的起点，
 * 从下一周才开始掉。
 *
 * @param {Set<number>} weeks 该项目的活跃周集合
 * @param {number} anchorTs 截至时间
 * @param {number} nowTs 现在
 * @returns {number} 活跃周数；判不出来返回 0（= 不衰减，宁可不动别瞎压）
 */
export function activeWeeksSince(weeks, anchorTs, nowTs) {
  if (!weeks || weeks.size === 0) return 0
  const w0 = weekIndex(anchorTs)
  const w1 = weekIndex(nowTs)
  if (!Number.isFinite(w0) || !Number.isFinite(w1)) return 0
  if (w1 <= w0) return 0
  // 一个自然周最多一根，所以不该超过 (w1 - w0)；超出说明集合脏了，夹一下。
  const span = w1 - w0
  let n = 0
  // 集合通常很小（单项目几十周），直接遍历集合比重建区间快
  for (const w of weeks) {
    if (w > w0 && w <= w1) n++
  }
  return n > span ? span : n
}

/**
 * 算一条记忆的时间衰减系数。
 *
 * @param {object} p
 * @param {number} p.anchorTs   截至时间（见 `anchorOf`）
 * @param {number} p.nowTs      现在
 * @param {Set<number>} p.weeks 该记忆所属项目的活跃周集合（没有就传空 Set）
 * @param {boolean} p.isOwn     是不是当前窗口正在管的项目
 * @param {object} [p.opts]     RECENCY_DEFAULTS 的覆盖
 * @returns {{factor:number, weeks:number, floor:number, cap:number}}
 */
export function recencyFactor(p) {
  // 和 `settleDecay` 同一个坑：`Object.assign` 会让显式 undefined 覆盖默认值，
  // 而 `clamp01(undefined)` 返回 1 ⇒ floor 变 1.0。虽然这个函数生产路径不用，
  // 但测试拿它当口径基准，行为必须和 settleDecay 一致，否则测的是一套、跑的是另一套。
  const o = Object.assign({}, RECENCY_DEFAULTS)
  if (p.opts && typeof p.opts === 'object') {
    for (const k of Object.keys(p.opts)) {
      const v = p.opts[k]
      if (v !== undefined && v !== null) o[k] = v
    }
  }
  const isOwn = p.isOwn === true
  const floor = clamp01(isOwn ? o.floorOwn : o.floorOther)
  const cap = clamp01(isOwn ? 1 : o.capOther)
  const n = activeWeeksSince(p.weeks, p.anchorTs, p.nowTs)
  const wk = Number(o.weekFactor)
  const useWk = Number.isFinite(wk) && wk > 0 && wk <= 1 ? wk : RECENCY_DEFAULTS.weekFactor
  if (n <= 0) {
    // 还没掉过：本项目满血，非本项目直接压到上限
    return { factor: Math.min(cap, 1), weeks: 0, floor, cap }
  }
  let f = Math.pow(useWk, n)
  if (f < floor) f = floor
  if (f > cap) f = cap
  return { factor: f, weeks: n, floor, cap }
}

function clamp01(x) {
  const n = Number(x)
  if (!Number.isFinite(n)) return 1
  if (n < 0) return 0
  if (n > 1) return 1
  return n
}

/**
 * 数一个半开区间 `(fromWeek, toWeek]` 里有几个活跃周。
 * @param {Set<number>|null} weeks
 * @param {number} fromWeek
 * @param {number} toWeek
 * @returns {number}
 */
export function weeksInRange(weeks, fromWeek, toWeek) {
  if (!weeks || weeks.size === 0) return 0
  if (!Number.isFinite(fromWeek) || !Number.isFinite(toWeek)) return 0
  if (toWeek <= fromWeek) return 0
  const span = toWeek - fromWeek
  let n = 0
  for (const w of weeks) if (w > fromWeek && w <= toWeek) n++
  return n > span ? span : n
}

/**
 * 🛑 结算一条记忆「现在」的衰减系数 —— **只算不写库**。
 *
 * 两种入口：
 *   ① 从没结算过（`decay_factor` / `decay_week` 是 NULL）→ 按 `created_at`/`last_accessed_at`
 *      现算。老库迁移过来全是 NULL，走的也是这条，不需要批量回填。
 *   ② 结算过 → 从 `decay_week` 结算到本周，乘 `weekFactor ^ n`。
 *
 * 🛑 **锁定**（`decay_lock = 1`）：直接返回上限，永不衰减。
 *
 * @param {object} real 整行（要 decay_factor / decay_week / decay_lock / created_at / last_accessed_at）
 * @param {object} p {weeks, isOwn, nowTs, opts}
 * @returns {{factor:number, floor:number, cap:number, weeks:number, locked:boolean,
 *            settledWeek:number, needPersist:boolean}}
 */
export function settleDecay(real, p) {
  // 🛑🛑 2026-12-09 审计 P1（这条决定发布版能不能用）：
  //    `Object.assign({}, RECENCY_DEFAULTS, p.opts)` 会把**显式的 undefined 覆盖到默认值上**。
  //    而 `clamp01(undefined)` 返回 **1**（那是 cap 的语义，不是 floor 的）——
  //    于是 `floor = 1.0` ⇒ **本项目永不衰减**，而且一行日志都不打。
  //    三个调用点全是 `config.recencyXxx` 直接传（没配就是 undefined），
  //    而发布版 `cordis.patch.yml` 里四个 `recency*` 键一个都没有 ⇒
  //    **别人装上 v0.7.16，时间衰减等于没装**。所以这里必须过滤 undefined / null。
  //    复现：同一条 8 周都活跃的条记忆，opts 带 undefined 得到 {factor:1, floor:1}；
  //    opts 全空（用默认）得到 {factor:0.6096, floor:0.5}。
  const o = Object.assign({}, RECENCY_DEFAULTS)
  if (p.opts && typeof p.opts === 'object') {
    for (const k of Object.keys(p.opts)) {
      const v = p.opts[k]
      if (v !== undefined && v !== null) o[k] = v
    }
  }
  const isOwn = p.isOwn === true
  const floor = clamp01(isOwn ? o.floorOwn : o.floorOther)
  const cap = clamp01(isOwn ? 1 : o.capOther)
  const nowRaw = Number(p.nowTs)
  const nowTs = Number.isFinite(nowRaw) && nowRaw > 0 ? nowRaw : Date.now()
  const nowWeek = weekIndex(nowTs)
  const wkRaw = Number(o.weekFactor)
  const wk = Number.isFinite(wkRaw) && wkRaw > 0 && wkRaw <= 1 ? wkRaw : RECENCY_DEFAULTS.weekFactor

  // 锁定：永远满血（但仍受非本项目上限约束 —— 锁的是"不再变老"，不是"跨项目也不退"）
  if (Number(real && real.decay_lock) === 1) {
    return { factor: cap, floor, cap, weeks: 0, locked: true, settledWeek: nowWeek, needPersist: false }
  }

  // 🛑 2026-12-09 审计 P1：判「结算过」必须用 `!= null` 判原始值，不能只靠 Number() + isFinite。
  //    `Number(null)` 是 **0**、`Number(undefined)` 是 NaN —— 前者能通过 isFinite，
  //    于是"从没写过 decay_week"会被当成"写过于第 0 周（1970）"，
  //    `weeksInRange(0, nowWeek)` 把全部活跃周都数进去 ⇒ 一条记忆**一次被压到地板**。
  //    同文件 296 行的 `!= null` 才是对的口径，这里对齐。
  const rawF = real ? real.decay_factor : null
  const rawW = real ? real.decay_week : null
  const prevF = Number(rawF)
  const prevW = Number(rawW)
  const hasPrev =
    rawF != null && Number.isFinite(prevF) && prevF > 0 && rawW != null && Number.isFinite(prevW)

  let fRaw
  let n
  // 🛑 审计 P2：`decay_week` 落在未来（时钟回拨 / 外部写入 / 多机共库）时，
  //    `weeksInRange` 会返回 0，那条就**永久冻在现值**、再也不衰减，而且没有任何提示。
  //    当首次结算处理：用 anchor 重算并回写本周，让它自愈。
  if (hasPrev && prevW <= nowWeek) {
    n = weeksInRange(p.weeks, prevW, nowWeek)
    fRaw = prevF * Math.pow(wk, n)
  } else {
    // 首次结算：从「写进来 / 被用到」那一刻现算，不依赖任何存量状态
    const anchor = anchorOf(real)
    const aWeek = weekIndex(anchor)
    n = Number.isFinite(aWeek) ? weeksInRange(p.weeks, aWeek, nowWeek) : 0
    fRaw = Math.pow(wk, n)
  }
  let f = fRaw
  if (f < floor) f = floor
  if (f > cap) f = cap
  // 🛑🛑 审计 P1（第二个独立根因）：**必须把钳位前的值一并返回**。
  //    原来只返回钳位后的 `factor`，调用方拿它写库 ⇒ **「读取时的显示钳位」被持久化成了事实**：
  //    一条本项目记忆（真实 1.0）在**别的项目窗口**被注入一次，那边 cap=0.7 ⇒ 钳到 0.7 ⇒ 写进库，
  //    回到本项目要 3 次回弹才回得去，`memory_search` 的 treatAllAsOwn 也被这个存量值带偏。
  //    实测证据：线上已结算 236 条 = {1.0×150, **0.7×85**, 0.8×1} —— 那 0.7 正好是 capOther，
  //    不是衰减算出来的。
  return {
    factor: f, // 钳位后：给排序用
    raw: fRaw, // 钳位前：给写库用（写库只写事实，不写当前窗口的显示规则）
    floor,
    cap,
    weeks: n,
    locked: false,
    settledWeek: nowWeek,
    needPersist: true,
  }
}

/**
 * 回弹：这一轮真的被用到了，在**当前系数**上 +step。
 *
 * 🛑 为什么不回弹满（用户 2026-12-09 定）：回满等于「衰减从来没发生过」——
 *    一条半年没人碰的记忆偶尔被搜到一次就恢复满血，衰减就白做了。
 *    +0.1 会形成自动稳态：每周被注入一次 → 回弹 0.1 / 衰减 6%，稳在中高位；
 *    真没人碰的才继续掉。而且越靠下每 0.1 越值钱（0.3→0.4 ≈ 免掉 4.6 周，
 *    0.9→1.0 只免掉 1.7 周），正好是「快被忘掉的东西，用一次能续挺久」。
 *
 * @param {number} factor 结算后的系数
 * @param {object} p {cap, step}
 * @returns {number}
 */
export function bounceDecay(factor, p) {
  const cap = clamp01(p && p.cap)
  const rawStep = Number(p && p.step)
  const step = Number.isFinite(rawStep) && rawStep > 0 ? rawStep : RECENCY_DEFAULTS.bounceStep
  const f = Number(factor)
  if (!Number.isFinite(f)) return cap
  const next = f + step
  return next > cap ? cap : next
}

/**
 * 🛑 对「这一轮真的被用到的」几条做：结算 → 回弹 → 写库。
 *
 * 只给**真的进了注入 / 真的被取出来**的条目回弹 —— 候补池里那些算了分、
 * 但最后没被取用的**不算用过**，否则"被候选过一次"就等于"用过"，衰减同样失效。
 *
 * @param {Array<object>} picked 被取用的条目（要 id / level）
 * @param {object} p
 * @param {(hit:object)=>object|null} p.realOf 由 hit 取整行（含最新 decay_* 与 created_at）
 * @param {(proj:string, hit:object)=>boolean} [p.isOwnOf] 判是不是本项目
 * @param {(proj:string)=>Set<number>} p.weeksOf
 * @param {object} p.db 数据库句柄
 * @param {number} p.nowTs
 * @param {object} [p.opts]
 * @param {(s:string)=>void} [p.log]
 * @returns {{bounced:number, details:Array<{id:string,level:string,from:number,to:number,weeks:number}>}}
 */
export function bounceAndPersist(picked, p) {
  const out = { bounced: 0, failed: 0, details: [] }
  if (!Array.isArray(picked) || picked.length === 0) return out
  if (!p || !p.db || typeof p.realOf !== 'function') return out
  const nowRaw = Number(p.nowTs)
  const nowTs = Number.isFinite(nowRaw) && nowRaw > 0 ? nowRaw : Date.now()
  const LAYERS = new Set(['core', 'project', 'branch', 'detail'])
  const isGlobal = typeof p.isGlobal === 'function' ? p.isGlobal : (x) => x === '全局'
  // 🛑 2026-12-09 审计 P1：写库失败**不许静默吞掉**。
  //    原来 `catch { continue }` 一个字都不记，于是"另一窗口持写锁 > 5s""该表缺列"
  //    这些情况的表现和"这个功能根本没装"一模一样：日志里没有"衰减回弹"这一行，
  //    面板上看不到任何异常 —— 违反项目核心那条「失败要能看出来」。
  const failures = []
  const write = () => {
    // 整批包一个事务：部分写入比全不写更难排查（前几条进去、后面丢，还没提示）。
    // ⚠️ 用 `BEGIN` 本身是否成功来判断有没有进事务 —— 别用 `SELECT 1` 之类的探针，
    //    那种永远成功，`inTx` 恒为 true，RO/逐条写就退化了。
    let inTx = false
    try {
      p.db.exec('BEGIN')
      inTx = true
    } catch {
      /* 已经在事务里 / 这个句柄不支持显式事务：退化成逐条写，不影响正确性 */
    }
    for (const h of picked) {
      const lv = String((h && h.level) || '')
      if (!LAYERS.has(lv)) continue
      const id = h && h.id
      if (!id) continue
      let real
      try {
        real = p.realOf(h) // 传整个 hit（里面有 level），调用方好一次查准是哪张表
      } catch (e) {
        failures.push({ id: String(id).slice(0, 12), why: `读行失败 ${e && e.message}` })
        continue
      }
      if (!real) continue
      // 锁定的不动（它已经是上限了，也没有必要每次写库）
      if (Number(real.decay_lock) === 1) continue
      const proj = String(real.project || '').trim()
      // 🛑 审计 P2：bounceAndPersist 原来没有 applyRecency 的那几条护栏 ——
      //    core 行（没有 project 列）和「全局」行照样被结算并写进两列。
      //    当前无排序后果（applyRecency 里两处都 continue，而且命中只查 detail），
      //    但一旦命中扩层或面板读这两列，就是脏数据。这里补齐。
      if (!proj) continue // 没标项目：不参与
      if (
        String(proj)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .some((x) => isGlobal(x))
      ) {
        continue // 全局：一动不动
      }
      const isOwn = typeof p.isOwnOf === 'function' ? p.isOwnOf(proj, h) === true : false
      const weeks = p.weeksOf ? p.weeksOf(proj) : null
      const s = settleDecay(real, { weeks, isOwn, nowTs, opts: p.opts })
      // 🛑 回弹冷却：衰减每轮都结算（该掉就掉），但"加分"最多 bounceCooldownMs 一次。
      //    不冷却的话 `0.94 + 0.1 = 1.000`，衰减对本项目永远不发生（审计 P1）。
      const cdRaw = Number(p.opts && p.opts.bounceCooldownMs)
      const cooldown = Number.isFinite(cdRaw) && cdRaw >= 0 ? cdRaw : RECENCY_DEFAULTS.bounceCooldownMs
      const idKey = String(id)
      const lastB = lastBounceAt.get(idKey) || 0
      const canBounce = nowTs - lastB >= cooldown
      // 🛑 写库用的是 `s.raw`（钳位前的事实），不是 `s.factor`（按当前窗口规则钳过的显示值）。
      //    否则"别的项目窗口注入一次就把本项目记忆压到 0.7"（审计 P1，线上 0.7×85 就是这么来的）。
      const base = Number.isFinite(s.raw) ? s.raw : s.factor
      const next = canBounce ? bounceDecay(base, { cap: 1, step: p.opts && p.opts.bounceStep }) : base
      // 🛑 系数没变、也没经过活跃周 ⇒ **不用写库**。
      // 否则"已经满血"的条目每被注入一次就白写一次（实测 2026-12-09 日志里
      // 出现 `mem-xxx(1.00→1.00)` 这种行）。只跳过"已结算过"的，首次结算仍要写
      // （写一次 `decay_factor` 才能让下次走结算分支，不用每次从头现算）。
      // ⚠️ 判"结算过"必须用 `!= null`，不能 `Number.isFinite(Number(x))` ——
      //    `Number(null)` 是 0、`isFinite(0)` 是 true，会把"从没结算过"误判成"已结算"。
      const settledBefore = real.decay_factor != null && Number.isFinite(Number(real.decay_factor))
      if (settledBefore && Math.abs(next - Number(real.decay_factor)) < 1e-9 && s.weeks === 0) {
        continue
      }
      try {
        p.db
          .prepare(`UPDATE ${lv} SET decay_factor = ?, decay_week = ? WHERE id = ?`)
          .run(next, s.settledWeek, id)
      } catch (e) {
        failures.push({ id: String(id).slice(0, 12), why: `${lv} 写失败 ${e && e.message}` })
        continue
      }
      if (canBounce) {
        if (lastBounceAt.size > 5000) lastBounceAt.clear()
        lastBounceAt.set(idKey, nowTs)
      }
      out.bounced++
      out.details.push({
        id: String(id).slice(0, 12),
        level: lv,
        from: base, // 回弹前的真实值（不是钳位后的显示值）
        to: next,
        weeks: s.weeks,
        bouncedNow: canBounce,
      })
    }
    if (inTx) {
      try {
        p.db.exec(failures.length ? 'ROLLBACK' : 'COMMIT')
      } catch {
        /* 忽略：逐条写也已经落盘了 */
      }
    }
  }
  write()
  out.failed = failures.length
  if (failures.length > 0 && typeof p.log === 'function') {
    p.log(
      `衰减回弹失败 ${failures.length} 条（已回滚，不影响本轮排序）：` +
        failures.slice(0, 5).map((x) => `${x.id} ${x.why}`).join(' / '),
    )
  }
  if (out.bounced > 0 && typeof p.log === 'function') {
    p.log(
      `衰减回弹: ${out.bounced} 条 ` +
        out.details.map((x) => `${x.id}(${x.from.toFixed(2)}→${x.to.toFixed(2)})`).join(' '),
    )
  }
  return out
}

/**
 * 把每层表的写入时间聚合成「项目 → 活跃周集合」。
 *
 * 🛑 多值项目（`'甲,乙'`）**每个都注册**；层级项目（`'父/子/孙'`）**逐级注册** ——
 *    这样查 `父/子` 时能命中，查 `父` 也能命中（子项目的活也算父项目在动）。
 *    漏了层级注册的后果是「父项目天天空转、子项目记忆一直被当成停摆」。
 *
 * @param {object} d 数据库句柄（node:sqlite DatabaseSync）
 * @param {string[]} [layers] 要扫的层，默认四层全扫
 * @returns {Map<string, Set<number>>}
 */
export function buildProjectWeekSets(d, layers) {
  const out = new Map()
  const targets = layers && layers.length ? layers : ['core', 'project', 'branch', 'detail']
  const add = (proj, ts) => {
    const w = weekIndex(ts)
    if (!Number.isFinite(w)) return
    let s = out.get(proj)
    if (!s) {
      s = new Set()
      out.set(proj, s)
    }
    s.add(w)
  }
  for (const lv of targets) {
    let rows
    try {
      // 🛑 2026-12-09 审计 P2：必须排除 `archived` —— 归档条目的写入时间会被算成
      //    「这个项目那周在活跃」，活跃周集合偏大 ⇒ 同项目的老记忆衰减比实际该快，
      //    而用户完全看不到原因（他只知道"这条怎么掉这么快"）。
      rows = d.prepare(`SELECT project, created_at FROM ${lv} WHERE status != 'archived'`).all()
    } catch {
      continue // 表不存在 / 老库没有 project 列：跳过这层
    }
    for (const r of rows) {
      const ts = Number(r && r.created_at)
      if (!Number.isFinite(ts) || ts <= 0) continue
      const raw = String((r && r.project) || '').trim()
      if (!raw) continue
      for (const piece of raw.split(',')) {
        const p = piece.trim()
        if (!p) continue
        add(p, ts)
        // 逐级注册父项目：'父/子/孙' → '父'、'父/子'
        const segs = p.split('/')
        for (let i = 1; i < segs.length; i++) {
          add(segs.slice(0, i).join('/'), ts)
        }
      }
    }
  }
  return out
}

/**
 * 从活跃周集合里取某个项目名对应的集合。
 * 多值项目（`'甲,乙'`）取并集：任何一段在动都算在动。
 *
 * @param {Map<string, Set<number>>} sets
 * @param {string} proj 记忆里存的项目名（可能多值）
 * @returns {Set<number>}
 */
export function weeksForProject(sets, proj) {
  const empty = new Set()
  if (!sets || !proj) return empty
  const pieces = String(proj)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (pieces.length === 0) return empty
  if (pieces.length === 1) return sets.get(pieces[0]) || empty
  const merged = new Set()
  for (const p of pieces) {
    const s = sets.get(p)
    if (s) for (const w of s) merged.add(w)
  }
  return merged
}

/**
 * 🛑 **统一入口**：给一组检索结果乘上时间衰减系数，就地改 `h.score` 并重排。
 *
 * 为什么必须收口成一个函数（2026-12-09 踩过的坑：「同一个操作散在多个入口，
 * 改一处等于没改」）：降权有**两条路**——自动注入（inject.js）和 `memory_search`
 * 工具（index.js）。分散写两份的必然结局是"改了注入忘了搜索"，
 * 用户看到的还是两套行为。所以规则只写在这里，两边都调它。
 *
 * 护栏（一条都不能少，都是踩出来的）：
 *   ① 没标项目的不参与（漏标 ≠ 不相关）
 *   ② 含「全局」的**一动不动**（全局条目就是"哪个项目都该看见"的那批）
 *   ③ `activeProjects` 为空 → 完全不动（不知道这个窗口在干什么时宁可不管）
 *   ④ 非本项目只压「配了项目核心」的那些项目
 *   ⑤ **只乘系数，不删不筛**（取出阶段才决定注入几条）
 *
 * @param {Array<{id:string, score:number}>} hits 会被就地修改
 * @param {object} p
 * @param {(hit:any)=>any} p.realOf 由 hit 取整行（要 project/created_at/last_accessed_at）
 * @param {string[]} p.activeProjects 当前窗口正在管的项目
 * @param {string[]|null} [p.knownProjects] 配了项目核心的项目名（null = 全算已知）
 * @param {Map<string,Set<number>>|null} [p.projectWeeks] 项目活跃周集合
 * @param {number} [p.nowTs]
 * @param {object} [p.opts] 覆盖 RECENCY_DEFAULTS（含 capOther = 原 projectDownweight）
 * @param {boolean} [p.enabled] false = 退回老口径（非本项目一刀切乘 capOther）
 * @param {(s:string)=>void} [p.log]
 * @param {(proj:string)=>boolean} [p.isGlobal] 判「全局」用；不传就按字面量判
 * @param {boolean} [p.treatAllAsOwn] 把一切条目都当「本项目」处理。
 *   `memory_search` 用这个：模型主动搜的时候手上没有"当前窗口在干什么"这个信息，
 *   拿项目去藏东西等于凭猜测过滤；但"用得久没人碰的排后面"仍然成立。
 *   于是搜索走 `[floorOwn, 1.0]`，注入才走项目双区间。
 * @returns {{adjusted:number, own:number, other:number, minOwn:number, minOther:number}}
 */
export function applyRecency(hits, p) {
  const out = { adjusted: 0, own: 0, other: 0, minOwn: 1, minOther: 1 }
  if (!Array.isArray(hits) || hits.length === 0) return out
  const allOwn = p.treatAllAsOwn === true
  const active = Array.isArray(p.activeProjects)
    ? p.activeProjects.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
    : []
  if (active.length === 0 && !allOwn) return out // 护栏③

  const enabled = p.enabled !== false
  const known = Array.isArray(p.knownProjects) ? p.knownProjects : null
  const opts = Object.assign({}, RECENCY_DEFAULTS, p.opts || {})
  const nowRaw = Number(p.nowTs)
  const nowTs = Number.isFinite(nowRaw) && nowRaw > 0 ? nowRaw : Date.now()
  const isGlobal = typeof p.isGlobal === 'function' ? p.isGlobal : (x) => x === '全局'
  const realOf = typeof p.realOf === 'function' ? p.realOf : (h) => h

  const splitList = (stored) =>
    String(stored)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  const owns = (list) => list.some((x) => active.some((a) => x === a || x.startsWith(a + '/')))
  const isKnown = (list) => !known || list.some((x) => known.some((k) => x === k || x.startsWith(k + '/')))

  for (const h of hits) {
    const real = realOf(h)
    const proj = String((real && real.project) || '').trim()
    if (!proj) continue // 护栏①
    const list = splitList(proj)
    if (list.some((x) => isGlobal(x))) continue // 护栏②
    const mine = allOwn ? true : owns(list)
    if (!mine && !isKnown(list)) continue // 护栏④
    let f
    if (enabled) {
      const weeks = p.projectWeeks ? weeksForProject(p.projectWeeks, proj) : null
      f = settleDecay(real, { weeks, isOwn: mine, nowTs, opts }).factor
    } else {
      if (mine) continue
      f = clamp01(opts.capOther)
    }
    if (!(f < 1)) continue // 满血：不白乘一次
    h.score = h.score * f
    out.adjusted++
    if (mine) {
      out.own++
      if (f < out.minOwn) out.minOwn = f
    } else {
      out.other++
      if (f < out.minOther) out.minOther = f
    }
  }
  if (out.adjusted > 0 && typeof hits.sort === 'function' && hits.length > 1) {
    hits.sort((x, y) => y.score - x.score)
  }
  if (typeof p.log === 'function') {
    const shown = active.slice(0, 10).join(' / ')
    const more = active.length > 10 ? ` …共${active.length}个` : ''
    p.log(
      `时间衰减[${enabled ? '按活跃周' : '关·老口径'}]: ${out.adjusted} 条压过` +
        `（本项目 ${out.own} 条，最深 ×${out.minOwn.toFixed(2)}` +
        ` / 其他 ${out.other} 条，最深 ×${out.minOther.toFixed(2)}）` +
        `（活跃项目：${shown}${more}）`,
    )
  }
  return out
}
