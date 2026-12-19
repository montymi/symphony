"""Real TLS, real Node ledger, actual Python agent; only upstream is scripted."""
import json
import os
import pathlib
import ssl
import sqlite3
import subprocess
import tempfile
import unittest
import httpx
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
                class DropAcknowledgement(httpx.HTTPTransport):
                    dropped = False

                    def handle_request(self, request):
                        response = super().handle_request(request)
                        if not self.dropped and request.url.path.endswith("/chat/completions"):
                            self.dropped = True
                            response.read()
                            response.close()
                            raise httpx.ReadError("lost acknowledgement", request=request)
                        return response

                tls = ssl.create_default_context(cafile=d+"/cert.pem")
                transport = DropAcknowledgement(verify=tls, trust_env=False)
                result=run(cfg,token,transport=transport,verify=tls)
                self.assertTrue(transport.dropped)
                self.assertEqual(result["edits"],[{"path":"a.py","old":"answer = 1","new":"answer = 2"}])
                self.assertEqual(result["newFiles"],{})
            finally:
                proc.terminate()
                _,err=proc.communicate(timeout=10)
            self.assertEqual(proc.returncode,0,err)
            with sqlite3.connect(d+"/runs.sqlite") as db:
                calls = db.execute("SELECT state,request,result FROM model_calls").fetchall()
                self.assertEqual(len(calls), 3)
                self.assertTrue(all(state == "succeeded" and request is None and result for state,request,result in calls))
                self.assertEqual(db.execute("SELECT count(*) FROM model_usage").fetchone()[0], 3)
                self.assertEqual(db.execute("SELECT count(*) FROM spend_reservations").fetchone()[0], 3)

if __name__=="__main__":
    unittest.main()
