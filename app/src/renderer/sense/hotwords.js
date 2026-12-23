/**
 * hotwords.js —— 热词表（领域词 + 常见误识变体）· 全项目唯一数据源
 *
 * 为什么需要一张表：
 *  本地 ASR（SenseVoice）对中文同音字/近音字、弱读字容易给出「听起来一样、写出来不通」
 *  的结果。这些错字会同时污染三处下游——唤醒判定、本地指令正则、云端大模型理解。
 *  把「正确词 ← 常见误识写法」集中成一张表，就能一处维护、多处受益。
 *
 * 这张表被谁用：
 *  1. `asr-correct.js` —— 识别文本后处理，别名 → 正名（纠正表由本表构建）；
 *  2. `local-pipeline.js` —— 把用户自定义词（config.voice.hotwords）一并传进来；
 *  3. `src/main/main.cjs` —— 把**用户自定义**领域词注入云端提示词（内置词是通用词，
 *     大模型本来就认识，不必占用 prompt；只有用户专属术语才值得注入）。
 *
 * 收录原则（非常重要，直接决定会不会把正常聊天改坏）：
 *  · aliases 必须是「正常中文里几乎不会出现的写法」。像「订单」「小说」「剪影」「阴凉」
 *    这类本身就是常用词的写法**一律不收**——收了会把正常句子改成别的意思。
 *  · 只收**词组**（长度 >= 2 字），绝不做孤立单字替换。
 *  · 别名与正名相同、或别名重复指向不同正名的，构建时会被安全跳过（见 toConfusionMap）。
 *  · 拿不准就不收：漏纠正只是偶尔听错，错纠正会让用户觉得「这助手乱改我说话」。
 *
 * 想加自己的词？两种方式：
 *  · 只自己用：往配置 `voice.hotwords` 里加（字符串，或 {term, aliases:[]}），见 README/使用说明；
 *  · 想普惠所有场景（比如这台机器常说的软件名）：直接加到下面的表里。
 */

/** @typedef {{ term: string, category: string, aliases: string[] }} Hotword */

/** @type {Hotword[]} */
export const HOTWORDS = [
  // —— 称呼：ASR 把「老大」听成别的 ——
  { term: '老大', category: '称呼', aliases: ['老达', '老搭', '老答'] },

  // —— 唤醒词（与 asr-correct.js 的 WAKE_ONLY_NEAR 分工：
  //     这里放「一听就是错的」写法；「小说/小索/小锁」这类本身是正常词的只在睡眠唤醒时句首认） ——
  { term: '小硕', category: '唤醒词', aliases: ['小朔', '小烁', '小槊', '小数', '小爽'] },

  // —— 音量 / 声音 ——
  { term: '静音', category: '音量', aliases: ['尽音', '静因', '禁音', '静阴'] },
  { term: '音量', category: '音量', aliases: ['音亮', '阴量', '因量'] },
  { term: '声音', category: '音量', aliases: ['声因', '生音', '声阴'] },

  // —— 亮度 / 屏幕 ——
  { term: '亮度', category: '显示', aliases: ['亮渡', '亮杜'] },
  { term: '屏幕', category: '显示', aliases: ['平幕', '凭幕', '平木', '屏暮'] },
  { term: '显示器', category: '显示', aliases: ['显事器', '显视器'] },
  { term: '截屏', category: '显示', aliases: ['截平', '结屏', '接屏'] },
  { term: '截图', category: '显示', aliases: ['结图', '接图'] },

  // —— 系统操作 ——
  // 关机/重启另有「近音等价类」在 intents.js 匹配(治开放集合的同音误识);
  // 这里只补**实测出来**、且等价类覆盖不到的错法(公 vs 关 不是同音,属个别误识)。
  { term: '关机', category: '电源', aliases: ['关几', '关鸡', '公机'] },
  { term: '重启', category: '电源', aliases: ['重起', '从启', '虫启', '重汽'] },
  { term: '锁屏', category: '电源', aliases: ['索屏'] },
  { term: '休眠', category: '电源', aliases: ['修眠'] },
  { term: '待机', category: '电源', aliases: ['带机', '戴机'] },

  // —— 媒体 ——
  { term: '切歌', category: '媒体', aliases: ['切哥', '切阁'] },
  { term: '暂停', category: '媒体', aliases: ['赞停', '攒停'] },
  { term: '播放', category: '媒体', aliases: ['播房'] },
  { term: '下一首', category: '媒体', aliases: ['下一手'] },
  { term: '上一首', category: '媒体', aliases: ['上一手'] },
  { term: '网易云音乐', category: '媒体', aliases: ['网已云', '网易云乐'] },

  // —— 天气 / 时间 ——
  { term: '天气', category: '查询', aliases: ['天汽', '天启'] },
  { term: '气温', category: '查询', aliases: ['气闻', '汽温'] },
  { term: '几点', category: '时间', aliases: ['几颠', '几电'] },

  // —— 备忘 / 提醒 / 搜索 ——
  { term: '提醒', category: '提醒', aliases: ['提兴', '题醒', '提省'] },
  { term: '搜索', category: '搜索', aliases: ['收索', '搜所'] },
  { term: '百度', category: '搜索', aliases: ['摆度'] },

  // —— 常用软件 ——
  { term: '微信', category: '软件', aliases: ['微心', '微新', '威信', '维信'] },
  { term: 'QQ', category: '软件', aliases: ['扣扣', '抠抠'] },
  { term: '浏览器', category: '软件', aliases: ['游览器', '流缆器', '浏缆器'] },
  { term: '钉钉', category: '软件', aliases: ['丁丁'] },
  { term: '飞书', category: '软件', aliases: ['飞叔'] },
  { term: '哔哩哔哩', category: '软件', aliases: ['必哩必哩', '哔哩必哩'] },

  // —— 文件与硬件 ——
  { term: '回收站', category: '文件', aliases: ['回收占', '回受站'] },
  { term: '文件夹', category: '文件', aliases: ['文件家', '文件甲'] },
  { term: '麦克风', category: '硬件', aliases: ['迈克风', '麦克丰'] },
  { term: '蓝牙', category: '硬件', aliases: ['兰牙'] },
  { term: '输入法', category: '硬件', aliases: ['输入发'] },
  { term: '任务栏', category: '硬件', aliases: ['任务兰'] },
];

/**
 * 把热词表摊平成「误识写法 → 正名」的纠正表。
 *
 * 安全处理:
 *  · term 或 alias 短于 2 字 → 跳过（单字替换太危险）；
 *  · alias 与 term 相同 → 跳过（无意义的自替换）；
 *  · 同一个 alias 被两个词声明 → 以**先出现者**为准，不覆盖（避免表内冲突造成随机行为）。
 *
 * @param {Hotword[]|null} [list] 省略(undefined)时用内置表;显式传 null/非数组视为"没有词"
 * @returns {Record<string, string>}
 */
export function toConfusionMap(list) {
  const src = list === undefined ? HOTWORDS : list;
  const map = {};
  for (const entry of Array.isArray(src) ? src : []) {
    const term = String(entry?.term || '').trim();
    if (term.length < 2) continue;
    for (const raw of Array.isArray(entry?.aliases) ? entry.aliases : []) {
      const alias = String(raw || '').trim();
      if (alias.length < 2 || alias === term) continue;
      if (Object.prototype.hasOwnProperty.call(map, alias)) continue; // 先到先得，不覆盖
      map[alias] = term;
    }
  }
  return map;
}

/**
 * 把用户自定义热词并入纠正表（配置 `voice.hotwords`）。
 *
 * 支持两种写法，用户按自己顺手来：
 *   "钉钉"                                  —— 只做「领域词注入提示词」，不做替换（没给别名，无从替换）；
 *   { term: '钉钉', aliases: ['丁丁'] }      —— 既注入提示词，也参与识别后纠错。
 *
 * ⚠️ 关键安全处理：用户一旦把某个词声明为**正名**，就必须把它从"待替换的错写形式"里摘掉。
 * 否则会连锁替换——例如内置表有 `维信 → 微信`，用户又声明 `维信` 是正名（别名 `微心`），
 * 若不摘除，`微心` 先被换成 `维信`、紧接着 `维信` 又被换成 `微信`，用户的自定义形同失效。
 *
 * @param {Record<string,string>} base 由 toConfusionMap 得到的表
 * @param {unknown} userHotwords 配置里的 voice.hotwords
 * @returns {Record<string,string>} 新表（不改动入参）
 */
export function mergeUserHotwords(base, userHotwords) {
  const out = { ...base };
  for (const item of Array.isArray(userHotwords) ? userHotwords : []) {
    if (typeof item === 'string') continue; // 纯字符串没有别名，纠错层无事可做
    const term = String(item?.term || '').trim();
    if (term.length < 2) continue;
    delete out[term]; // 正名不得再作为错写形式出现，防连锁替换
    for (const raw of Array.isArray(item?.aliases) ? item.aliases : []) {
      const alias = String(raw || '').trim();
      if (alias.length < 2 || alias === term) continue;
      out[alias] = term; // 用户显式声明优先于内置（用户比我们更懂自己的口音/术语）
    }
  }
  return out;
}

/**
 * 收集「正名」清单，供注入云端提示词使用。
 * 只返回 term（不带别名）—— 别名是给本地字符串替换用的，塞进 prompt 只会浪费 token。
 *
 * @param {unknown} userHotwords 配置里的 voice.hotwords（字符串或对象混排）
 * @returns {string[]} 去重后的正名列表
 */
export function collectTerms(userHotwords) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(userHotwords) ? userHotwords : []) {
    const term = String(typeof item === 'string' ? item : item?.term || '').trim();
    if (term.length < 2 || seen.has(term)) continue;
    seen.add(term);
    out.push(term);
  }
  return out;
}
