# -*- coding: utf-8 -*-
"""WS 鉴权单测(server_v2._token_ok)。

运行(项目根目录下):
    backend\\.venv\\Scripts\\python.exe -m unittest backend.tests.test_ws_auth -v   # 或见下方 __main__ 用法

回归重点(历史真 bug):旧写法 `getattr(ws.request,"path","") or getattr(ws,"path","")`
在 websockets 12.x(request=None)下恒取到空串,导致**正确 token 也被拒**。
这里同时覆盖 12.x(ws.path)与 13.x(ws.request.path)两种取值形态。
"""
import importlib
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class FakeRequest:
    def __init__(self, path):
        self.path = path


class Ws12:
    """websockets 12.x:request 为 None,路径在 ws.path。"""
    def __init__(self, path):
        self.request = None
        self.path = path


class Ws13:
    """websockets 13.x:路径在 ws.request.path。"""
    def __init__(self, path):
        self.request = FakeRequest(path)


def load_server(env_token):
    """设置/清除 LOCAL_PIPELINE_TOKEN 后重新加载模块,返回模块对象。"""
    if env_token is None:
        os.environ.pop("LOCAL_PIPELINE_TOKEN", None)
    else:
        os.environ["LOCAL_PIPELINE_TOKEN"] = env_token
    from app import server_v2
    return importlib.reload(server_v2)


class TestTokenOk(unittest.TestCase):
    def tearDown(self):
        os.environ.pop("LOCAL_PIPELINE_TOKEN", None)

    def test_correct_token_accepted_both_ws_versions(self):
        sv = load_server("secret123")
        self.assertTrue(sv._token_ok(Ws12("/?token=secret123")), "12.x 正确 token 应通过")
        self.assertTrue(sv._token_ok(Ws13("/?token=secret123")), "13.x 正确 token 应通过")

    def test_wrong_or_missing_token_rejected(self):
        sv = load_server("secret123")
        self.assertFalse(sv._token_ok(Ws12("/?token=wrong")))
        self.assertFalse(sv._token_ok(Ws13("/?token=wrong")))
        self.assertFalse(sv._token_ok(Ws12("/")))
        self.assertFalse(sv._token_ok(Ws13("/")))

    def test_token_with_other_query_params(self):
        sv = load_server("secret123")
        self.assertTrue(sv._token_ok(Ws13("/?foo=1&token=secret123&bar=2")))
        self.assertTrue(sv._token_ok(Ws12("/?foo=1&token=secret123")))

    def test_malformed_paths_do_not_crash(self):
        sv = load_server("secret123")
        self.assertFalse(sv._token_ok(Ws12(None)))
        self.assertFalse(sv._token_ok(Ws12("")))
        self.assertFalse(sv._token_ok(Ws13(None)))

    def test_non_ascii_token_uses_bytes_compare(self):
        # compare_digest 对非 ASCII 的 str 会抛 TypeError;实现用 bytes 比较,不应崩
        sv = load_server("令牌abc")
        # 关键:不抛异常即可(裸中文 URL 未解码时通常不等,但必须安全返回布尔)
        self.assertIsInstance(sv._token_ok(Ws12("/?token=令牌abc")), bool)
        self.assertIsInstance(sv._token_ok(Ws13("/?token=%E4%BB%A4%E7%89%8Cabc")), bool)

    def test_empty_env_token_makes_gate_disabled(self):
        sv = load_server("")
        self.assertEqual(sv.AUTH_TOKEN, "", "空 token -> 处理器不校验")
        # 仍可直接调用:非空 got 与空 AUTH_TOKEN 不等
        self.assertFalse(sv._token_ok(Ws13("/?token=x")))


if __name__ == "__main__":
    unittest.main(verbosity=2)