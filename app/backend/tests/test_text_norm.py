# -*- coding: utf-8 -*-
"""text_norm 文本规范化单测。

运行(backend 目录下):
    .venv\\Scripts\\python.exe -m unittest tests.test_text_norm -v

回归重点:数字/英文/符号不得被静默丢弃(原 bug:TTS 跳过数字)。
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.text_norm import normalize, int_to_chinese, number_to_chinese  # noqa: E402


class TestIntToChinese(unittest.TestCase):
    def test_basic(self):
        cases = {0: "零", 1: "一", 9: "九", 10: "十", 11: "十一",
                 15: "十五", 20: "二十", 99: "九十九", 100: "一百",
                 101: "一百零一", 110: "一百一十", 1000: "一千",
                 1001: "一千零一", 10000: "一万", 100000: "十万",
                 12345: "一万二千三百四十五", 100000000: "一亿"}
        for n, want in cases.items():
            self.assertEqual(int_to_chinese(n), want, f"n={n}")

    def test_negative(self):
        self.assertEqual(int_to_chinese(-5), "负五")

    def test_number_helper_decimal(self):
        self.assertEqual(number_to_chinese("3.14"), "三点一四")
        self.assertEqual(number_to_chinese("-2.5"), "负二点五")


class TestNormalize(unittest.TestCase):
    def test_digit_in_sentence(self):
        # 核心 bug:数字必须保留为中文
        self.assertEqual(normalize("我有3个苹果"), "我有三个苹果")
        self.assertEqual(normalize("价格是25块"), "价格是二十五块")

    def test_no_oov_left_behind(self):
        # 规范化后不应残留任何 ASCII 字母/数字/常见符号
        import re
        samples = ["温度36.5℃", "增长12.5%", "售价99$", "编号A7",
                   "2026年", "QQ 12345678", "1+1=2", "3:30"]
        for s in samples:
            out = normalize(s)
            self.assertIsNone(
                re.search(r"[A-Za-z0-9%$#@&*+=℃°]", out),
                f"残留未规范化字符: {s!r} -> {out!r}",
            )

    def test_time(self):
        self.assertEqual(normalize("现在15:30"), "现在十五点三十分")
        self.assertEqual(normalize("08:05"), "八点零五分")
        self.assertEqual(normalize("9:00"), "九点整")

    def test_ordinal(self):
        self.assertEqual(normalize("第3名"), "第三名")

    def test_percent(self):
        self.assertEqual(normalize("增长了12.5%"), "增长了百分之十二点五")
        self.assertEqual(normalize("-3%"), "负百分之三")

    def test_currency(self):
        self.assertEqual(normalize("99$"), "九十九美元")
        self.assertEqual(normalize("$99"), "九十九美元")
        self.assertEqual(normalize("¥25.5"), "二十五点五元")

    def test_year(self):
        self.assertEqual(normalize("2026年"), "二零二六年")

    def test_long_serial(self):
        self.assertEqual(normalize("12345678"), "一二三四五六七八")

    def test_empty(self):
        self.assertEqual(normalize(""), "")
        self.assertIsNone(normalize(None))

    def test_pure_chinese_unchanged(self):
        s = "今天天气真不错,我们出去走走吧。"
        self.assertEqual(normalize(s), s)


if __name__ == "__main__":
    unittest.main()
