"""Real TLS, real Node ledger, actual Python agent; only upstream is scripted."""
import json
import os
import pathlib
import ssl
import subprocess
import tempfile
import unittest
from deepagents_worker import run

class HTTPSLoopTest(unittest.TestCase):
    def test_full_loop(self):
        with tempfile.TemporaryDirectory() as d:
            subprocess.run(["openssl","req","-x509","-newkey","rsa:2048","-nodes","-days","1",
                "-subj","/CN=127.0.0.1","-addext","subjectAltName=IP:127.0.0.1",
                "-keyout",d+"/key.pem","-out",d+"/cert.pem"],check=True,capture_output=True)
            fixture=pathlib.Path(__file__).with_name("https-fixture.mjs")
            proc=subprocess.Popen(["node",str(fixture),d],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
            try:
                cfg=json.loads(proc.stdout.readline())
                token=cfg.pop("token")
                cfg.update(task="Change answer from 1 to 2",files=["a.py"],maxOutputTokens=2048)
                result=run(cfg,token,verify=ssl.create_default_context(cafile=d+"/cert.pem"))
                self.assertEqual(result["edits"],[{"path":"a.py","old":"answer = 1","new":"answer = 2"}])
                self.assertEqual(result["newFiles"],{})
            finally:
                proc.terminate()
                _,err=proc.communicate(timeout=10)
            self.assertEqual(proc.returncode,0,err)

if __name__=="__main__":
    unittest.main()
