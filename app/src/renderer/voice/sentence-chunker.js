/**
 * 流式文本 -> 适合 TTS 的短句切片(纯函数,可单测)。
 *
 * 为什么在渲染层:LLM 增量在这里产出,分句后逐句投给 TTS,
 * 于是"生成 / 合成 / 播放"三段流水线并行(v1 在 Python 里与合成同线程串行,
 * 合成一慢就把生成堵住)。
 *
 * ─────────────────────────────────────────────────────────────
 * 设计要点(2026-09-21 重做,依据真机实测)
 *
 * 实测暴露的两个真实缺陷:
 *   ① 无标点时按 hi 硬切会把词**拦腰截断**:「…加到提」+「醒列表…」("提醒"被切开)、
 *      「…把它记」+「在小本子上」("记在"被切开);
 *   ② 弱标点门槛过低(旧 lo=8)导致语义碎片:出现「对吧？」这种 3 字独立成段,
 *      而每段都会独立起调/收尾,听起来像句中多了个句号。
 * 另有一条实测否定结论:**切碎不会让总时长稳定变长**(2 段 −4.7% / 3 段 +2.2%),
 * 所以不要去做"减少停顿"这类无效优化,只需治"截断词语"和"碎片"。
 *
 * 因此本版的切点选择规则:
 *   1. **首段短、后续长**(渐进切分)—— 这条阈值不对称是**实测数据**逼出来的:
 *      VITS 合成约 **2.5 倍实时**,31 字要 **3.08s** 才出声,8 字只要 **0.93s**
 *      (`scripts/dev/probe-synth-latency.py`)。所以首段门槛必须小(否则"首声"要等 3 秒);
 *      而后续段可以放大 —— 后端单 worker 里"合成(0.4×时长)"远快于"播放(1.0×时长)",
 *      段长大不会造成卡顿,却能显著减少"每段独立起调"的断句感。
 *   2. **弱标点(逗号类)门槛高**:首段之后必须累积到 weakLo 才允许在逗号处切 ——
 *      这是消除"一句话被切碎"的关键,也是「对吧？」碎片的根因。
 *   3. **强标点(句末)优先**:句子结束就该切;首段取**最早**够格的强标点(求快),
 *      后续段取窗口内**最靠后**的标点(求自然)。
 *   4. **硬切前先找标点 + 留出前瞻余量**:长度到 hi 但窗口内没有够格的标点时,先放宽到
 *      "任何标点";实在没有才硬切,且要求再多 8 字余量 —— 避免"文本马上就要结束"
 *      时抢先硬切,把结尾切成「你一次」这种碎片。
 *   5. **硬切做词边界修正**:向右/向左微调切点,避开
 *      「不能收尾的虚词」「不能开头的依附字」「会被拆开的常用双字词」「数字串中间」。
 *      这是启发式(不是分词器),但足以覆盖实测踩到的坑。
 * ─────────────────────────────────────────────────────────────
 */

const STRONG = '。！？!?…;；\n';
const WEAK = ',，、:：';

/** 硬切前要求的前瞻余量:缓冲至少要比 hi 多这么多字,才允许硬切(给"结尾"留判断余地) */
const HARD_LOOKAHEAD = 8;

/** 不能作为片段**结尾**的字(虚词/助词/介词/连词/副词;硬切时右移或左移避开) */
const NO_TAIL = new Set(
  ('的了着过和与及或在把被给对向从为由就都也还又很太更最不没是要会能可而则且并但如若虽所之其等比跟同让使得地').split(''),
);
/** 不能作为片段**开头**的字(语气助词、只能后附的补语标记;硬切时避让) */
const NO_HEAD = new Set('的了着过吧呢吗啊呀哦嗯嘛啦呗在到得地'.split(''));
/** 会被拆开的常用双字词(硬切点落在这类词的中间时挪开);领域词优先,便于扩展 */
const KEEP = new Set([
  // 本项目的指令/领域词
  '提醒', '音量', '亮度', '屏幕', '截屏', '截图', '锁屏', '关机', '重启', '静音',
  '播放', '暂停', '打开', '关闭', '天气', '气温', '微信', '浏览',
  // 高频通用词
  '记在', '时间', '明天', '后天', '今天', '昨天', '上午', '下午', '晚上', '现在',
  '时候', '如果', '因为', '所以', '但是', '可以', '需要', '应该', '然后', '之后',
  '之前', '一个', '一下', '我们', '他们', '你们', '这个', '那个', '什么', '怎么',
  '里面', '外面', '上面', '下面', '帮你', '可能', '觉得', '准备', '记录', '调整',
  '增加', '减少', '问题', '地方', '东西', '事情', '朋友', '同学', '工作', '学习',
  '方式', '方法', '消息', '信息', '内容', '结果', '原因', '意思', '大概', '左右',
]);

/** 数字/小数/百分号的成员判定(避免把 100 或 3.5 或 50% 切开) */
const NUMBERISH = /[\d.%％]/;

/** 硬切时允许的微调幅度(字) */
const MAX_SHIFT = 6;

/** 按引擎取默认切分门槛(引擎不同,每句固定开销不同:VITS 开销小可切短,cosyvoice2 切碎反而更慢) */
export function chunkOptsFor(engine) {
  if (String(engine || '').includes('cosyvoice')) {
    return { firstStrongLo: 6, firstWeakLo: 12, strongLo: 10, weakLo: 32, hi: 48 };
  }
  return { firstStrongLo: 4, firstWeakLo: 8, strongLo: 6, weakLo: 24, hi: 30 };
}

/**
 * 归一化选项。
 * 兼容旧调用 `{lo, hi}`(等价于所有门槛都取 lo),便于外部/历史代码平滑迁移。
 */
function resolveOpts(o = {}) {
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  if (o.strongLo === undefined && o.lo !== undefined) {
    const lo = Math.max(2, num(o.lo, 8));
    const hi = Math.max(lo + 2, num(o.hi, lo + 2));
    return { firstStrongLo: lo, firstWeakLo: lo, strongLo: lo, weakLo: lo, hi };
  }
  const strongLo = Math.max(1, num(o.strongLo, 6));
  const hi = Math.max(strongLo + 2, num(o.hi, 30));
  return {
    firstStrongLo: Math.max(1, num(o.firstStrongLo, 4)),
    firstWeakLo: Math.max(1, num(o.firstWeakLo, 8)),
    strongLo,
    weakLo: Math.max(1, num(o.weakLo, 24)),
    hi,
  };
}

/** 在 [from, to] 闭区间内找 chars 里出现的第一个下标(找不到返回 -1) */
function firstIndexIn(buf, chars, from, to) {
  const end = Math.min(to, buf.length - 1);
  for (let i = Math.max(0, from); i <= end; i++) if (chars.includes(buf[i])) return i;
  return -1;
}

/** 在 [from, to] 闭区间内找 chars 里出现的最后一个下标(找不到返回 -1) */
function lastIndexIn(buf, chars, from, to) {
  const end = Math.min(to, buf.length - 1);
  for (let i = end; i >= Math.max(0, from); i--) if (chars.includes(buf[i])) return i;
  return -1;
}

/** 在 p 处切开是否是个"像样的边界" */
function isGoodBoundary(buf, p) {
  if (p <= 0 || p >= buf.length) return false;
  const prev = buf[p - 1];
  const next = buf[p];
  if (NO_TAIL.has(prev) || NO_HEAD.has(next)) return false;
  if (KEEP.has(prev + next)) return false;
  if (NUMBERISH.test(prev) && NUMBERISH.test(next)) return false; // 别把 100 / 3.5 / 50% 切开
  return true;
}

/**
 * 硬切点微调:先看原位,再向右、向左各找最多 MAX_SHIFT 字,取最近的好边界。
 * 都找不到就退回原位(宁可切得难看,也不能不切 —— 否则永远不出声)。
 */
function adjustHardCut(buf, at) {
  if (isGoodBoundary(buf, at)) return at;
  for (let d = 1; d <= MAX_SHIFT; d++) {
    if (isGoodBoundary(buf, at + d)) return at + d;
    if (isGoodBoundary(buf, at - d)) return at - d;
  }
  return Math.min(at, buf.length);
}

/**
 * 选出下一个切点(返回 0 = 还不够,需要更多文本)。
 * @param {string} buf 缓冲
 * @param {object} o 归一化后的选项
 * @param {boolean} isFirst 是否是本轮的**第一片**(第一片求"快",之后求"自然")
 */
function pickCut(buf, o, isFirst) {
  const strongMin = isFirst ? o.firstStrongLo : o.strongLo;
  const weakMin = isFirst ? o.firstWeakLo : o.weakLo;
  const hi = Math.min(o.hi, buf.length); // 允许切到 hi(含),但不超过现有长度

  // 1) 强标点:首片取最早(尽快出声),后续取窗口内最靠后(韵律更完整)
  if (buf.length >= strongMin) {
    const i = isFirst
      ? firstIndexIn(buf, STRONG, strongMin - 1, hi)
      : lastIndexIn(buf, STRONG, strongMin - 1, hi);
    if (i >= 0) return i + 1;
  }

  // 2) 弱标点:必须累积够长才承认,这是"不把一句话切碎"的关键闸门
  if (buf.length >= weakMin) {
    const i = isFirst
      ? firstIndexIn(buf, WEAK, weakMin - 1, hi)
      : lastIndexIn(buf, WEAK, weakMin - 1, hi);
    if (i >= 0) return i + 1;
  }

  // 3) 还没到 hi,继续等更多增量
  if (buf.length <= o.hi) return 0;

  // 4) 已超 hi:放宽到"任何标点",并允许向前多看 HARD_LOOKAHEAD 字找标点 ——
  //    能落在标点上就绝不硬切(哪怕比 hi 多几个字)
  const lookEnd = Math.min(buf.length - 1, o.hi + HARD_LOOKAHEAD);
  const any = lastIndexIn(buf, STRONG + WEAK, Math.min(strongMin, weakMin) - 1, lookEnd);
  if (any >= 0) return any + 1;

  // 5) 前瞻余量不足:再等等。可能只是这一小段没标点,全文马上要结束 ——
  //    急着硬切就会把结尾切成「你一次」这种碎片
  if (buf.length < o.hi + HARD_LOOKAHEAD) return 0;

  // 6) 真硬切:做词边界修正
  return adjustHardCut(buf, Math.min(o.hi, buf.length));
}

/**
 * @param {string} input 累计 buffer
 * @param {{first?:boolean, firstStrongLo?:number, firstWeakLo?:number, strongLo?:number, weakLo?:number, hi?:number, lo?:number}} opts
 *   `first`:**由调用方**标注"本轮还没出过任何一片"。splitChunks 是无状态的,
 *   无法自己记住跨次调用的状态 —— 不传则视为 true(单次调用的默认语义)。
 * @returns {{chunks:string[], rest:string}}
 */
export function splitChunks(input, opts = {}) {
  const o = resolveOpts(opts);
  const chunks = [];
  let buf = String(input || '');

  while (buf.length) {
    const isFirst = opts.first !== false && chunks.length === 0;
    const cut = pickCut(buf, o, isFirst);
    if (cut <= 0) break;
    const piece = buf.slice(0, cut);
    if (piece.trim()) chunks.push(piece);
    buf = buf.slice(cut);
  }
  return { chunks, rest: buf };
}

/** 本轮结束:把剩余文本作为最后一句吐出 */
export function flushChunks(rest) {
  const s = String(rest || '');
  return s.trim() ? [s] : [];
}
