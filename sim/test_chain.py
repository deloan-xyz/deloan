#!/usr/bin/env python3
"""Offline checks for chain.py's reader (no network): Go string decoding,
strict parsing, and the bounds on answers.

    cd sim && python3 -m unittest test_chain     (or python3 sim/test_chain.py)
"""
import os, sys, unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import chain  # noqa: E402

# strconv.Quote's output for each byte string, produced by Go 1.x's
# strconv.Quote (the function qeval uses to print a string result).
GO_QUOTED = [
    ('"plain"', b'plain'),
    ('"a\\"b\\\\c\'d"', b'a"b\\c\'d'),
    ('"line\\nnext\\ttab\\r\\a\\b\\f\\v"', b'line\nnext\ttab\r\x07\x08\x0c\x0b'),
    ('"\\x00\\x01\\x1f\\x7f"', b'\x00\x01\x1f\x7f'),
    ('"é中😀"', b'\xc3\xa9\xe4\xb8\xad\xf0\x9f\x98\x80'),
    ('"\\u200b\\u00ad\\ufeff"', b'\xe2\x80\x8b\xc2\xad\xef\xbb\xbf'),
    ('"\\U000e0001"', b'\xf3\xa0\x80\x81'),
    ('"{\\"items\\":[{\\"account\\":\\"g1abc\\",\\"debt\\":\\"5\\"}],\\"next\\":\\"g1abc\\",\\"note\\":\\"x\\\\\\"y\\"}"',
     b'{"items":[{"account":"g1abc","debt":"5"}],"next":"g1abc","note":"x\\"y"}'),
    ('"\\u0085\\u2028\\u2029"', b'\xc2\x85\xe2\x80\xa8\xe2\x80\xa9'),
    ('"tab\\\\t not escape"', b'tab\\t not escape'),
    ('""', b''),
]

# Literals strconv.Unquote accepts though Quote never writes them.
GO_ACCEPTED = [('"\\101\\102"', "AB"), ('"\\x41"', "A"), ('"\\U0001F600"', "😀"), ('"\\u00e9"', "é"),
               ('"raw\ttab"', "raw\ttab")]

# Literals strconv.Unquote refuses (checked with Go).
GO_REFUSED = ['"\\ud800"', '"\\400"', '"\\q"', '"a"b"', '"\\x4"', '"\\U00110000"', '"a\nb"', '"\\\'"',
              '"unterminated', 'plain', '"', '"trailing\\"', '"\\"']


class GoUnquote(unittest.TestCase):
    def test_strconv_quote_output(self):
        for quoted, raw in GO_QUOTED:
            with self.subTest(quoted=quoted):
                self.assertEqual(chain.go_unquote(quoted), raw.decode("utf-8"))

    def test_other_accepted_literals(self):
        for quoted, want in GO_ACCEPTED:
            with self.subTest(quoted=quoted):
                self.assertEqual(chain.go_unquote(quoted), want)

    def test_refused_literals(self):
        for quoted in GO_REFUSED:
            with self.subTest(quoted=quoted):
                with self.assertRaises(ValueError):
                    chain.go_unquote(quoted)

    def test_bytes_that_are_not_utf8(self):
        with self.assertRaises(ValueError):
            chain.go_unquote('"\\xff\\xfe ok"')

    def test_not_the_same_as_python_or_json(self):
        # \x escapes are bytes in Go, code points in Python; \a and \v are not JSON.
        self.assertEqual(chain.go_unquote('"\\xc3\\xa9"'), "é")
        self.assertEqual(chain.go_unquote('"\\a\\v"'), "\x07\x0b")


class QevalString(unittest.TestCase):
    def test_one_string(self):
        doc = '{"items":[],"next":"g1x","title":"a \\"storm\\"\\n"}'
        quoted = '("' + doc.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n") + '" string)'
        self.assertEqual(chain.qeval_string(quoted + "\n"), doc)

    def test_anything_else_is_refused(self):
        for text in ('(5 uint64)', '("a" string)\n("b" string)', '("a" string)\n(undefined)',
                     '(nil *gno.land/r/sys/users.UserData)', '', 'data: ("a" string)', '("a\\q" string)'):
            with self.subTest(text=text):
                with self.assertRaises(ValueError):
                    chain.qeval_string(text)


class Parsing(unittest.TestCase):
    def test_first_bool_is_strict(self):
        self.assertTrue(chain.first_bool("(true bool)"))
        self.assertFalse(chain.first_bool("(false bool)\n"))
        self.assertTrue(chain.first_bool("(true bool)\n(undefined)"))  # nil error after it
        for text in ("", "(nil bool)", "(true bool)x", "true", "(1 int)", "(false bool)\n(&{boom} *errors.err)",
                     "Error: query failed"):
            with self.subTest(text=text):
                with self.assertRaises(chain.RPCError):
                    chain.first_bool(text)

    def test_first_int_reads_the_first_result_only(self):
        self.assertEqual(chain.first_int("(14075 int32)\n(undefined)"), 14075)
        self.assertEqual(chain.first_int('("-160142" string)\n(undefined)'), -160142)
        with self.assertRaises(chain.RPCError):
            chain.first_int("(nil error)\n(5 int32)")


class FakeResponse:
    def __init__(self, chunks, clock=None, step=0):
        self.chunks, self.clock, self.step = list(chunks), clock, step

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, n):
        if self.clock:
            self.clock.t += self.step
        return self.chunks.pop(0) if self.chunks else b""


class FakeClock:
    def __init__(self):
        self.t = 0.0

    def monotonic(self):
        return self.t


class Bounds(unittest.TestCase):
    def setUp(self):
        self.saved = (chain.urllib.request.urlopen, chain.time)
        self.addCleanup(self.restore)

    def restore(self):
        chain.urllib.request.urlopen, chain.time = self.saved

    def test_answers_over_the_cap_are_refused(self):
        big = [b"x" * 65536] * ((chain.MAX_RESPONSE >> 16) + 2)
        chain.urllib.request.urlopen = lambda url, timeout: FakeResponse(big)
        with self.assertRaises(chain.RPCError) as e:
            chain.qeval("http://node", "gno.land/r/x.F()")
        self.assertIn("larger than", str(e.exception))

    def test_a_slow_answer_hits_the_deadline(self):
        clock = FakeClock()
        chain.time = clock
        chunks = [b"{"] * 100
        chain.urllib.request.urlopen = lambda url, timeout: FakeResponse(chunks, clock, step=1.0)
        with self.assertRaises(chain.RPCError) as e:
            chain.get_json("http://node/status", timeout=20)
        self.assertIn("not complete after 20 s", str(e.exception))

    def test_network_errors_become_rpc_errors(self):
        def refuse(url, timeout):
            raise ConnectionRefusedError("refused")
        chain.urllib.request.urlopen = refuse
        with self.assertRaises(chain.RPCError):
            chain.height("http://node")

    def test_tick_count_is_capped(self):
        saved = chain.qeval
        self.addCleanup(setattr, chain, "qeval", saved)
        chain.qeval = lambda rpc, expr, timeout=20: "(slice[" + ",".join(f"({t} int32)" for t in range(50)) + "] []int32)"
        with self.assertRaises(chain.RPCError) as e:
            chain.pool_snapshot("http://node", max_ticks=10)
        self.assertIn("50 initialised ticks", str(e.exception))


if __name__ == "__main__":
    unittest.main()
