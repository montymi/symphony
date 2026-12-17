import unittest
import json
from deepagents_worker import EXIT, ConfigError, ToolError, exit_code, validate_config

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
    def test_bad_scope(self):
        for value in [["../a"], ["/a"], [".git/config"], ["x/%2e"], ["a", "a"], []]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                validate_config({**self.cfg,"files":value})
    def test_bad_binding(self):
        for k,v in [("repo","other/sesh"),("run","other"),("commit","main"),("task","")]:
            with self.subTest(key=k), self.assertRaises(ValueError):
                validate_config({**self.cfg,k:v})

class ExitCodeTest(unittest.TestCase):
    """The worker's stderr is discarded, so these codes are the only way a failure says why."""
    def test_each_failure_kind_has_its_own_code(self):
        class Status(Exception):
            def __init__(self, code):
                self.status_code = code
        class ConnectError(Exception):
            pass
        class GraphRecursionError(Exception):
            pass
        cases = [
            (ImportError("x"), "import"), (ConfigError("x"), "config"), (json.JSONDecodeError("x", "", 0), "envelope"),
            (ToolError("file outside scope"), "tool"), (ToolError("patch budget exhausted"), "patch_budget"),
            (Status(404), "broker_4xx"), (Status(429), "broker_4xx"), (Status(503), "broker_5xx"),
            (ConnectError("x"), "broker_transport"), (GraphRecursionError("x"), "agent"),
        ]
        for error, kind in cases:
            with self.subTest(kind=kind):
                self.assertEqual(exit_code(error), EXIT[kind])

    def test_the_cause_is_followed_and_the_codes_are_distinct(self):
        try:
            try:
                raise ToolError("patch budget exhausted")
            except ToolError as inner:
                raise RuntimeError("tool node failed") from inner
        except RuntimeError as wrapped:
            self.assertEqual(exit_code(wrapped), EXIT["patch_budget"])
        self.assertEqual(len(set(EXIT.values())), len(EXIT))
        self.assertNotIn(1, EXIT.values())
        self.assertNotIn(11, EXIT.values())  # the wrapper's own: result over the size limit
        self.assertEqual(exit_code(RuntimeError("anything else")), 1)

    def test_a_bad_configuration_is_a_config_error(self):
        with self.assertRaises(ConfigError):
            validate_config({"broker": "https://b.example.com"})

if __name__ == "__main__":
    unittest.main()
