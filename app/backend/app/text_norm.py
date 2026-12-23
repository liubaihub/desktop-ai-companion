# -*- coding: utf-8 -*-
"""文本规范化(Text Normalization, TN)。

为什么需要它:
    基座 sherpa VITS 中文模型的 tokens 只有注音声/韵母,lexicon 里
    **没有阿拉伯数字、英文字母、% + - = 等符号**。这些字符进入合成器会被
    当作 OOV 直接 `Ignore OOV` 静默丢弃 —— 表现为"助手回答跳过数字不读"。
    sherpa-onnx 1.13.7 的 VITS config 又不支持 rule_fsts(无法挂载模型自带的
    number.fst),因此在应用层补一道文本规范化。

覆盖:
    · 整数 / 小数 / 负数(支持 万、亿 大数读法)
    · 百分比 25% / 25％
    · 序数 "第3" / "3楼" 等(数字前带"第")
    · 时间 3:30 / 12:05
    · 金额 25$ / 25块(数字后接货币符号)
    · 常见符号 -> 中文读法
    · 英文字母 -> 中文谐音兜底(不静默丢弃)

入口:normalize(text)。纯函数,无第三方依赖。
"""
import re

_DIGITS = "零一二三四五六七八九"
_SMALL = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"]

# 英文字母中文谐音兜底(仅在模型无法读英文时避免被静默吞掉)
_LETTER = {
    "A": "诶", "B": "必", "C": "西", "D": "第", "E": "伊", "F": "艾弗", "G": "居",
    "H": "艾尺", "I": "艾", "J": "杰", "K": "开", "L": "艾尔", "M": "艾姆",
    "N": "恩", "O": "哦", "P": "屁", "Q": "丘", "R": "阿尔", "S": "艾斯",
    "T": "踢", "U": "优", "V": "维", "W": "达布尔优", "X": "艾克斯",
    "Y": "歪", "Z": "贼",
}

# 常见符号 -> 中文读法(按出现位置做替换)
_SYMBOL = {
    "％": "百分号", "%": "百分号",
    "℃": "摄氏度", "℉": "华氏度",
    "°": "度", "$": "美元", "€": "欧元", "￥": "元", "¥": "元",
    "#": "井号", "@": "艾特", "&": "和", "=": "等于", "＋": "加",
    "+": "加", "×": "乘以", "*": "乘以", "÷": "除以", "/": "斜杠",
    "~": "至", "～": "至", "—": "至",
}


def _section4(n: int) -> str:
    """0..9999 -> 中文(千百十个),节内零用'零',不负责节间拼接。"""
    if n == 0:
        return ""
    units = ["", "十", "百", "千"]
    nums = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"]
    out = ""
    zero = False
    pos = 0
    x = n
    while x > 0:
        d = x % 10
        if d == 0:
            if out and not zero:
                zero = True
                out = "零" + out
        else:
            zero = False
            out = nums[d] + units[pos] + out
        x //= 10
        pos += 1
    # 10..19 口语省"一": "十" 而非 "一十"
    if 10 <= n < 20:
        out = out[1:] if out.startswith("一") else out
    return out


def int_to_chinese(n: int) -> str:
    """任意整数 -> 中文读法(支持负数、亿/万分级)。"""
    if n == 0:
        return "零"
    if n < 0:
        return "负" + int_to_chinese(-n)

    big = [(10 ** 8, "亿"), (10 ** 4, "万")]
    out = ""
    rest = n
    for base, name in big:
        if rest >= base:
            sec = rest // base
            rest %= base
            out += _section4(sec) + name
    if rest > 0:
        # 万/亿与个节之间有空档要补"零"
        if out and rest < 1000:
            out += "零"
        out += _section4(rest)
    elif out.endswith(("零",)):
        out = out[:-1]
    return out


def _fractional_to_chinese(frac: str) -> str:
    """小数部分逐位读:'05' -> '零五'。"""
    return "".join(_DIGITS[int(c)] for c in frac if c.isdigit())


def number_to_chinese(num: str) -> str:
    """匹配到的数字串(可含负号/小数点) -> 中文。"""
    neg = num.startswith("-")
    body = num[1:] if neg else num
    out = ""
    if "." in body:
        whole, frac = body.split(".", 1)
        whole_i = int(whole) if whole else 0
        out = int_to_chinese(whole_i) + "点" + _fractional_to_chinese(frac)
    else:
        out = int_to_chinese(int(body))
    return ("负" + out) if neg else out


# hh:mm(:ss) 时间
_TIME_RE = re.compile(r"(\d{1,2}):(\d{2})(?::(\d{2}))?")

# 序数:第 + 数字
_ORDINAL_RE = re.compile(r"第\s*(\d+)")

# 核心数字:可选负号,整数或小数。前瞻只排除数字(防止小数被拆);
# 字母后的数字(型号/编号如 A7)仍需正常读出,字母在后续步骤再转中文。
_NUM_RE = re.compile(r"(?<!\d)-?\d+(?:\.\d+)?")


def _replace_time(m) -> str:
    h = int(m.group(1))
    mi = int(m.group(2))
    s = m.group(3)
    txt = f"{int_to_chinese(h)}点"
    if mi == 0 and s is None:
        return txt + "整"
    txt += ("零" if mi < 10 else "") + int_to_chinese(mi) + "分"
    if s is not None:
        si = int(s)
        if si:
            txt += ("零" if si < 10 else "") + int_to_chinese(si) + "秒"
    return txt


def normalize(text: str) -> str:
    """把不被中文 VITS 支持的数字/字母/符号规范化为中文。"""
    if not text:
        return text
    s = str(text)

    # 1) 时间(在普通数字前,避免冒号两侧被分别处理)
    s = _TIME_RE.sub(_replace_time, s)

    # 2) 序数 "第3" -> "第三"
    s = _ORDINAL_RE.sub(lambda m: "第" + int_to_chinese(int(m.group(1))), s)

    # 3) 百分比: 25% -> 百分之二十五; -3% -> 负百分之三
    def _pct(m):
        num = m.group(1)
        cn = number_to_chinese(num)
        if cn.startswith("负"):
            return "负百分之" + cn[1:]
        return "百分之" + cn

    s = re.sub(r"(-?\d+(?:\.\d+)?)\s*[％%]", _pct, s)

    # 4) 货币: 25$ / $25 -> 二十五美元
    for sym, word in (("$", "美元"), ("€", "欧元"), ("￥", "元"), ("¥", "元")):
        s = re.sub(
            r"(-?\d+(?:\.\d+)?)\s*" + re.escape(sym),
            lambda m, w=word: number_to_chinese(m.group(1)) + w,
            s,
        )
        s = re.sub(
            re.escape(sym) + r"\s*(-?\d+(?:\.\d+)?)",
            lambda m, w=word: number_to_chinese(m.group(1)) + w,
            s,
        )

    # 5a) 超长数字串(>=7 位,电话/QQ/卡号特征)逐位读,不按大数。
    #     5~6 位仍可能是普通数量(如 100000人),交给大数读法。
    s = re.sub(
        r"(?<!\d)(-?)(\d{7,})(?!\d)",
        lambda m: ("负" if m.group(1) else "") + "".join(_DIGITS[int(c)] for c in m.group(2)),
        s,
    )
    # 5b) 4 位年份: 2026年 -> 二零二六年
    s = re.sub(
        r"(?<!\d)(\d{4})\s*年",
        lambda m: "".join(_DIGITS[int(c)] for c in m.group(1)) + "年",
        s,
    )

    # 5c) 普通数字
    s = _NUM_RE.sub(lambda m: number_to_chinese(m.group(0)), s)

    # 6) 其余符号
    for sym, word in _SYMBOL.items():
        s = s.replace(sym, word)

    # 7) 英文字母 -> 中文谐音(逐字母,大写缩写逐字读)
    s = re.sub(
        r"[A-Za-z]",
        lambda m: _LETTER.get(m.group(0).upper(), ""),
        s,
    )

    # 合并多余空白
    s = re.sub(r"[ \t]{2,}", " ", s)
    return s


if __name__ == "__main__":
    import sys

    if len(sys.argv) > 1:
        sys.stdout.write(normalize(" ".join(sys.argv[1:])))
    else:
        for _t in [
            "我有3个苹果", "价格是25块", "现在15:30", "第3名",
            "增长了12.5%", "售价99$", "负5度", "一共1234人",
        ]:
            print(f"{_t}  =>  {normalize(_t)}")
