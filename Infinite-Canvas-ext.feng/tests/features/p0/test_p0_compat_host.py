"""Offline tests for the opt-in protocol adapter. No network or provider data."""

import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from support.harness import load_module


class CompatHostTests(unittest.TestCase):
    def setUp(self):
        # Never load the developer's host file during the test.
        with patch.object(Path, 'read_text', return_value='Gateway.Example.invalid\n'):
            self.plugin = load_module('features/superx-openai-compat/patch.py')
        self.app = SimpleNamespace(effective_protocol=lambda p, m: p['protocol'])

    def test_absent_configuration_leaves_dispatch_untouched(self):
        with patch.object(Path, 'read_text', side_effect=FileNotFoundError):
            self.plugin.SUPERX_HOST = self.plugin._configured_host()
        original = self.app.effective_protocol
        self.assertFalse(self.plugin.apply(self.app))
        self.assertIs(self.app.effective_protocol, original)

    def test_only_exact_host_and_supported_models_are_changed(self):
        self.assertTrue(self.plugin.apply(self.app))
        self.assertFalse(self.plugin.apply(self.app))
        provider = dict(base_url='https://gateway.example.invalid/v1', protocol='gemini')
        for model in ('gemini-4-argon', 'gemini-4-neon'):
            self.assertEqual(self.app.effective_protocol(provider, model), 'openai')
        self.assertEqual(self.app.effective_protocol(provider, 'other'), 'gemini')
        for host in ('other.gateway.example.invalid', 'gateway.example.invalid.other'):
            other = dict(provider, base_url='https://' + host)
            self.assertEqual(self.app.effective_protocol(other, 'gemini-4-argon'), 'gemini')
        provider['protocol'] = 'other'
        self.assertEqual(self.app.effective_protocol(provider, 'gemini-4-argon'), 'other')
