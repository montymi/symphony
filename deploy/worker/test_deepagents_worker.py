import unittest
import json
from deepagents_worker import (EXIT, MAX_EDIT_SIDE, MAX_EDITS, MAX_NEW_FILE, MAX_OUTPUT_TOKENS, MODEL_TIMEOUT_SECONDS, RECURSION_LIMIT, RESULT_BUDGET,
                               ConfigError, Guard, MAX_REFUSALS, MAX_SAME_REFUSALS, Proposal, failure_name, ToolError, exit_code, validate_config)

class ConfigTest(unittest.TestCase):
    def setUp(self):
        self.cfg = dict(broker="https://broker.example.com", run="sesh-"+"a"*64,
                        repo="montymi/sesh", commit="b"*40, task="change a file", files=["src/a.py"])
    def test_valid(self):
        self.assertEqual(validate_config(self.cfg), self.cfg)
    def test_bad_origins(self):
        for value in ["http://broker.example.com", "https://user:pass@broker.example.com", "https://broker.example.com/path", "https://broker.example.com?x=1"]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                validate_config({**self.cfg, "broker":value})
    def test_the_output_limit_is_the_operators_and_is_bounded(self):
        self.assertEqual(validate_config({**self.cfg, "maxOutputTokens": 32768})["maxOutputTokens"], 32768)
        for bad in [0, 1023, 131073, -1, 1.5, "8192", None, True]:
            with self.subTest(bad=bad), self.assertRaises(ConfigError):
                validate_config({**self.cfg, "maxOutputTokens": bad})

    def test_bad_scope(self):
        for value in [["../a"], ["/a"], [".git/config"], ["x/%2e"], ["a", "a"], []]:
            ¶»§q«^