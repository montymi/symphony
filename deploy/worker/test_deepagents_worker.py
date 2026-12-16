import unittest
from deepagents_worker import validate_config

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

if __name__ == "__main__":
    unittest.main()
