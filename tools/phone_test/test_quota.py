"""Offline regression checks for the Mac phone inbox. Run with python3 tools/phone_test/test_quota.py."""
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import phone


class InboxTests(unittest.TestCase):
    def setUp(self):
        self.cloud = Mock(SHARES={"cloud": {"account": "test"}})
        self.cloud.cf.return_value = {"success": True, "result": []}
        self.clock = Mock(return_value=86400)
        env = patch.multiple(phone, app=Mock(TESTING=False, GEN=[0], PENDING=[], WRITING=[]),
                             share=self.cloud, save=Mock(), get_token=Mock(return_value="test"),
                             fingerprint=Mock(return_value="same"), _LAST_CHANGE_SEEN=[0, None],
                             CFG={"online": True, "kv": "test", "lastFinger": "same"},
                             JOB={"status": "idle"}, _next_pull=0, _list_reset=0)
        env.start()
        self.addCleanup(env.stop)
        timer = patch.object(phone.time, "time", self.clock)
        timer.start()
        self.addCleanup(timer.stop)

    def test_idle_day(self):
        for t in range(86400, 172800, 45):
            self.clock.return_value = t
            phone._auto_sync()
        self.assertEqual(self.cloud.cf.call_count, 480)
        self.assertNotIn("prefix=", self.cloud.cf.call_args.args[1])

    def test_block_and_reset(self):
        self.cloud.cf.side_effect = [{"success": False, "errors": [{"code": 10048}]},
                                     {"success": True, "result": []}]
        phone._auto_sync()
        self.assertEqual(phone.JOB["status"], "error")
        self.assertNotIn("lastPull", phone.CFG)
        self.clock.return_value = 172799
        phone._auto_sync()
        self.assertEqual(self.cloud.cf.call_count, 1)
        self.clock.return_value += 1
        phone._auto_sync()
        self.assertEqual(self.cloud.cf.call_count, 2)
        self.assertIn("lastPull", phone.CFG)
        self.assertEqual(phone.JOB["status"], "idle")

    def test_mac_push_does_not_rescan(self):
        phone._auto_sync()
        phone.fingerprint.return_value = "changed"
        with patch.object(phone, "sync_now") as sync:
            for t in (86445, 86490):
                self.clock.return_value = t
                phone._auto_sync()
            sync.assert_called_once_with(force=False, pulled=(0, 0, []))
        self.assertEqual(self.cloud.cf.call_count, 1)


if __name__ == "__main__":
    unittest.main()
