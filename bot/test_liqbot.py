#!/usr/bin/env python3
"""Offline checks for liqbot.py (no gnokey, no chain, nothing sent).

    python3 bot/test_liqbot.py
"""
import inspect, io, json, os, sys, types, unittest
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "sim"))
import chain  # noqa: E402
import liqbot  # noqa: E402

A = "g1" + "a" * 38
B = "g1" + "c" * 38
C = "g1" + "d" * 38


def go_quote(s):
    """strconv.Quote for the ASCII JSON the realm writes."""
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n") + '"'


def answer(items, nxt, **extra):
    doc = {"items": [{"account": x, "debt": "100", "collateral": "300", "healthFactor": "0.9"} for x in items],
           "next": nxt, "oracle": "ok", "paused": False, "liquidationsFrom": 0}
    doc.update(extra)
    return "(" + go_quote(json.dumps(doc, separators=(",", ":"))) + " string)\n"


def borrowers_answer(items, nxt):
    return "(" + go_quote(json.dumps({"items": items, "next": nxt}, separators=(",", ":"))) + " string)\n"


class Chain:
    """Answers LiquidatableJSON from a script of pages keyed by cursor."""

    def __init__(self, pages):
        self.pages, self.asked = pages, []

    def qeval(self, a, expr):
        self.asked.append(expr)
        after = expr.split('"')[1]
        page = self.pages[after]
        if isinstance(page, Exception):
            raise page
        return page


def args(**kw):
    d = dict(realm="gno.land/r/x/deloan/markets", remote="tcp://127.0.0.1:1", chainid="dev", home="/none",
             key="bot", interval=10.0, max_repay=1 << 62, gas_fee="500000ugnot", gas_wanted=500_000_000,
             max_backoff=600.0)
    d.update(kw)
    return types.SimpleNamespace(**d)


class SameDecoder(unittest.TestCase):
    def test_copy_matches_sim_chain(self):
        for name in ("go_unquote", "qeval_string"):
            self.assertEqual(inspect.getsource(getattr(liqbot, name)), inspect.getsource(getattr(chain, name)))
        self.assertEqual(liqbot._ESCAPES, chain._ESCAPES)
        self.assertEqual(liqbot._HEX, chain._HEX)

    def test_escapes_inside_the_json(self):
        doc = {"items": [], "next": "", "note": 'a "quoted" \\ word\nline'}
        text = "(" + go_quote(json.dumps(doc)) + " string)"
        self.assertEqual(json.loads(liqbot.qeval_string(text)), doc)


class Paging(unittest.TestCase):
    def setUp(self):
        self.saved = liqbot.qeval
        self.addCleanup(setattr, liqbot, "qeval", self.saved)

    def use(self, pages):
        c = Chain(pages)
        liqbot.qeval = c.qeval
        return c

    def test_pages_until_next_is_empty_even_through_empty_pages(self):
        c = self.use({"": answer([], A), A: answer([B], B), B: answer([], C), C: answer([], "")})
        items, _ = liqbot.liquidatable(args(), 1)
        self.assertEqual([i["account"] for i in items], [B])
        self.assertEqual(len(c.asked), 4)

    def test_unreadable_page_raises(self):
        for bad in ("(nil error)", '("{not json" string)', "(" + go_quote('{"items":[]}') + " string)",
                    answer(["g1short"], ""), liqbot.QueryError("node down")):
            with self.subTest(bad=str(bad)[:40]):
                self.use({"": answer([], A), A: bad})
                with self.assertRaises(liqbot.QueryError):
                    liqbot.liquidatable(args(), 1)

    def test_cursor_must_move_forward(self):
        self.use({"": answer([], B), B: answer([], A)})
        with self.assertRaises(liqbot.QueryError) as e:
            liqbot.liquidatable(args(), 1)
        self.assertIn("does not move", str(e.exception))
        self.use({"": answer([], B), B: answer([], B)})
        with self.assertRaises(liqbot.QueryError):
            liqbot.liquidatable(args(), 1)

    def test_cursor_must_be_an_address(self):
        self.use({"": answer([], 'g1") || true || ("')})
        with self.assertRaises(liqbot.QueryError):
            liqbot.liquidatable(args(), 1)


class Borrowers(unittest.TestCase):
    def setUp(self):
        self.saved = liqbot.qeval
        self.addCleanup(setattr, liqbot, "qeval", self.saved)

    def test_short_and_empty_pages_do_not_end_the_walk(self):
        c = Chain({"": borrowers_answer([], A), A: borrowers_answer([B], B), B: borrowers_answer([C], "")})
        liqbot.qeval = c.qeval
        self.assertEqual(liqbot.borrowers(args(), 2), [B, C])
        self.assertTrue(all(e.startswith("BorrowersJSON(2, ") for e in c.asked))

    def test_items_must_be_addresses(self):
        liqbot.qeval = Chain({"": borrowers_answer([{"account": A}], "")}).qeval
        with self.assertRaises(liqbot.QueryError):
            liqbot.borrowers(args(), 1)


class Rounds(unittest.TestCase):
    def setUp(self):
        self.saved = liqbot.qeval
        self.addCleanup(setattr, liqbot, "qeval", self.saved)
        self.sent, self.t, self.ok = [], 1000.0, False

    def send(self, a, market, addr, fee):
        self.sent.append((market, addr, fee))
        return self.ok

    def round(self, pages, failures, a=None):
        liqbot.qeval = Chain(pages).qeval
        with redirect_stdout(io.StringIO()) as out:
            liqbot.run_round(a or args(), [1], failures, now=lambda: self.t, send=self.send)
        return out.getvalue()

    def test_liquidates_what_the_realm_lists(self):
        self.ok = True
        self.round({"": answer([A], B), B: answer([C], "")}, {})
        self.assertEqual(self.sent, [(1, A, "500000ugnot"), (1, C, "500000ugnot")])

    def test_failed_liquidations_back_off(self):
        failures, pages = {}, {"": answer([A], "")}
        self.round(pages, failures)                 # fails: next try after 20 s
        self.t += 5
        self.round(pages, failures)                 # too early: not sent
        self.t += 20
        self.round(pages, failures)                 # retried, fails again: 40 s
        self.assertEqual(len(self.sent), 2)
        self.assertEqual(failures[(1, A)][0], 2)
        self.round({"": answer([], "")}, failures)  # no longer listed: forgotten
        self.assertEqual(failures, {})

    def test_an_unreadable_market_is_skipped_not_emptied(self):
        out = self.round({"": "garbage"}, {})
        self.assertIn("skipping market 1", out)
        self.assertEqual(self.sent, [])

    def test_fee_from_the_gas_price(self):
        saved = liqbot.gnokey_query
        self.addCleanup(setattr, liqbot, "gnokey_query", saved)
        liqbot.gnokey_query = lambda a, path, data=None: '{\n  "gas": "1000",\n  "price": "1ugnot"\n}\n'
        self.assertEqual(liqbot.gas_fee(args(gas_fee=None)), "500000ugnot")
        liqbot.gnokey_query = lambda a, path, data=None: "garbage"
        with self.assertRaises(liqbot.QueryError):
            liqbot.gas_fee(args(gas_fee=None))


if __name__ == "__main__":
    unittest.main()
