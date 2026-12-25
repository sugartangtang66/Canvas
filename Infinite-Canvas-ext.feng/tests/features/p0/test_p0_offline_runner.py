"""Verify the runner's boundary: reject real traffic but allow asyncio wakeups."""

import socket
import unittest


class OfflineRunnerTests(unittest.TestCase):
    def test_blocks_external_connections_before_any_network_io(self):
        with self.assertRaisesRegex(RuntimeError, "禁止新建网络连接"):
            socket.create_connection(("example.invalid", 443), timeout=0.01)

    def test_windows_asyncio_socketpair_is_still_available(self):
        left, right = socket.socketpair()
        try:
            left.send(b"x")
            self.assertEqual(right.recv(1), b"x")
        finally:
            left.close()
            right.close()

