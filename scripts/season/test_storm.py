#!/usr/bin/env python3
"""Offline checks for storm.py (no chain, nothing sent): the price always
goes back, re-runs resume or put it back, cancelled storms never run.

    python3 scripts/season/test_storm.py
"""
import json, os, shutil, sys, tempfile, types, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import storm  # noqa: E402

START = 1_800_000_000
BASE = -13905
POOL = "gno.land/r/g1x/deloan/testnet/pool"
PATH = "gno.land/r/g1x/deloan/testnet/tgns.TGNS:gno.land/r/gnoland/wugnot.wugnot:3000"


def season(cancelled=False, start=START, end=START + 4 * 3600, **extra):
    s = {"id": 1, "start": start, "end": end, "title": "first storm", "cancelled": cancelled}
    s.update(extra)
    return {"finalized": False, "storms": [s]}


class FakeChain:
    def __init__(self, season_doc, tick=BASE):
        self.doc, self.tick, self.sets, self.fee = season_doc, tick, [], "20000ugnot"
        self.fail_at, self.fail_restore = None, False

    def season(self):
        return self.doc

    def read_tick(self):
        return self.tick

    def set_tick(self, t):
        self.sets.append(t)
        if self.fail_at is not None and len(self.sets) >= self.fail_at and t != BASE:
            raise storm.StormError(f"SetTick {t} did not take effect")
        if self.fail_restore and t == BASE:
            raise storm.StormError("node down")
        self.tick = t


class Clock:
    def __init__(self, t):
        self.t, self.stop_at, self.stop_with, self.on_sleep = t, None, None, None

    def __call__(self):
        return self.t

    def sleep(self, s):
        self.t += s
        if self.on_sleep:
            self.on_sleep(self)
        if self.stop_at is not None and self.t >= self.stop_at:
            self.stop_at = None
            raise self.stop_with


class Storm(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="storm-test-")
        self.addCleanup(shutil.rmtree, self.dir)
        self.state = os.path.join(self.dir, "storm.json")
        self.log = []

    def args(self, **kw):
        d = dict(storm=1, pool=POOL, path=PATH, start=0, duration=3600, move=-0.40, hold=1800, recover=3600,
                 step=60, state=self.state, restore=False)
        d.update(kw)
        return types.SimpleNamespace(**d)

    def run_storm(self, ch, clock, **kw):
        return storm.run(self.args(**kw), ch, clock=clock, sleep=clock.sleep, say=self.log.append)

    def saved(self):
        with open(self.state) as f:
            return json.load(f)

    def test_path(self):
        plan = {"start": 100, "duration": 100, "hold": 50, "recover": 100, "base": 0, "target": -1000}
        self.assertEqual([storm.path_tick(plan, t) for t in (0, 100, 150, 199, 200, 249, 250, 300, 349, 350, 999)],
                         [0, 0, -500, -990, -1000, -1000, -1000, -500, -10, 0, 0])
        self.assertEqual(storm.target_tick(BASE, -0.40), BASE - 5109)  # 1.0001 ** -5109 = 0.59997

    def test_full_run_ends_at_the_starting_price(self):
        ch, clock = FakeChain(season()), Clock(START - 600)
        self.assertEqual(self.run_storm(ch, clock), 0)
        target = storm.target_tick(BASE, -0.40)
        self.assertEqual(min(ch.sets), target)
        self.assertEqual(ch.tick, BASE)
        self.assertTrue(all(target <= t <= BASE for t in ch.sets))
        self.assertEqual(self.saved()["status"], "done")
        self.assertLessEqual(clock.t, START + 4 * 3600)
        n = len(ch.sets)
        self.assertEqual(self.run_storm(ch, clock), 0)  # nothing more to do
        self.assertEqual(len(ch.sets), n)

    def test_a_failing_setter_stops_the_storm_and_puts_the_price_back(self):
        ch, clock = FakeChain(season()), Clock(START)
        ch.fail_at = 5
        with self.assertRaises(storm.StormError):
            self.run_storm(ch, clock)
        self.assertEqual(ch.tick, BASE)
        self.assertEqual(ch.sets[-1], BASE)
        self.assertEqual(self.saved()["status"], "running")
        # A re-run resumes the path where the clock is, then ends at the start price.
        ch.fail_at = None
        clock.t = START + 3600 + 600  # in the hold
        self.assertEqual(self.run_storm(ch, clock), 0)
        self.assertIn(storm.target_tick(BASE, -0.40), ch.sets[5:])
        self.assertEqual((ch.tick, self.saved()["status"]), (BASE, "done"))

    def test_ctrl_c_and_sigterm_put_the_price_back(self):
        for stop in (KeyboardInterrupt(), storm.Stop("signal 15")):
            with self.subTest(stop=type(stop).__name__):
                if os.path.exists(self.state):
                    os.remove(self.state)
                ch, clock = FakeChain(season()), Clock(START)
                clock.stop_at, clock.stop_with = START + 1800, stop
                with self.assertRaises(type(stop)):
                    self.run_storm(ch, clock)
                self.assertEqual(ch.tick, BASE)
                self.assertNotEqual(min(ch.sets), BASE)
                # Re-run after the path's end: only checks the price is back.
                clock.t = START + 4 * 3600
                n = len(ch.sets)
                self.assertEqual(self.run_storm(ch, clock), 0)
                self.assertEqual(len(ch.sets), n)
                self.assertEqual(self.saved()["status"], "done")

    def test_price_left_at_the_storm_level_is_put_back_on_rerun(self):
        ch, clock = FakeChain(season()), Clock(START)
        clock.stop_at, clock.stop_with = START + 1800, KeyboardInterrupt()
        ch.fail_restore = True
        with self.assertRaises(storm.StormError) as e:  # the restore failure wins over Ctrl-C
            self.run_storm(ch, clock)
        self.assertIn("not back", str(e.exception))
        self.assertNotEqual(ch.tick, BASE)
        ch.fail_restore = False
        self.assertEqual(self.run_storm(ch, clock, restore=True), 0)
        self.assertEqual((ch.tick, self.saved()["status"]), (BASE, "done"))

    def test_cancelled_storms_never_run(self):
        ch, clock = FakeChain(season(cancelled=True)), Clock(START - 600)
        with self.assertRaises(storm.StormError) as e:
            self.run_storm(ch, clock)
        self.assertIn("cancelled", str(e.exception))
        self.assertEqual(ch.sets, [])
        self.assertFalse(os.path.exists(self.state))

    def test_cancelled_while_waiting(self):
        ch, clock = FakeChain(season()), Clock(START - 3 * 3600)

        def cancel(c):
            if c.t >= START - 3600:
                ch.doc = season(cancelled=True)
        clock.on_sleep = cancel
        with self.assertRaises(storm.StormError):
            self.run_storm(ch, clock)
        self.assertEqual(ch.sets, [])

    def test_unannounced_or_out_of_window(self):
        cases = [(season(), dict(storm=2), "not scheduled"),
                 (season(end=START + 3600), {}, "past its announced end"),
                 (season(), dict(start=START - 60), "before the storm's announced start"),
                 ({"finalized": True, "storms": []}, {}, "finalized"),
                 (season(cancelled="no"), {}, "unreadable")]
        for doc, kw, words in cases:
            with self.subTest(words=words):
                ch = FakeChain(doc)
                with self.assertRaises(storm.StormError) as e:
                    self.run_storm(ch, Clock(START), **kw)
                self.assertIn(words, str(e.exception))
                self.assertEqual(ch.sets, [])

    def test_a_late_start_glides_from_now(self):
        ch, clock = FakeChain(season()), Clock(START + 600)
        self.assertEqual(self.run_storm(ch, clock), 0)
        self.assertEqual(self.saved()["start"], START + 600)
        self.assertLessEqual(abs(ch.sets[0] - BASE), 86)  # one 60 s step of the glide, no jump mid-storm

    def test_state_of_another_storm_is_refused(self):
        with open(self.state, "w") as f:
            json.dump({"storm": 2, "pool": POOL, "path": PATH, "base": 1, "status": "running"}, f)
        with self.assertRaises(storm.StormError):
            self.run_storm(FakeChain(season()), Clock(START))

    def test_restore_needs_a_recorded_start(self):
        with self.assertRaises(storm.StormError):
            self.run_storm(FakeChain(season()), Clock(START), restore=True)

    def test_default_state_name(self):
        self.assertEqual(storm.default_state_path(1, PATH), "storm-1-TGNS-wugnot-3000.json")


if __name__ == "__main__":
    unittest.main()
