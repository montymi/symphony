"""Exercise actual Deep Agents and ChatOpenAI against deterministic HTTP responses."""
import json
import unittest
import httpx
from deepagents_worker import run, MODEL

class AgentLoopTest(unittest.TestCase):
    def test_agent_reads_and_proposes(self):
        token="c"*64
        cfg=dict(broker="https://broker.example.com",run="sesh-"+"a"*64,
                 repo="montymi/sesh",commit="b"*40,task="Change answer from 1 to 2",
                 files=["a.py"])
        calls=[]
        def broker(req):
            self.assertEqual(req.url.host,"broker.example.com")
            self.assertEqual(req.headers["authorization"],"Bearer "+token)
            body=json.loads(req.content)
            if req.url.path=="/v1/operation":
                self.assertEqual(body["path"],"a.py")
                self.assertEqual(body["commit"],cfg["commit"])
                calls.append("read")
                return httpx.Response(200,json={"result":"answer = 1\n"})
            self.assertEqual(req.url.path,"/runs/"+cfg["run"]+"/v1/chat/completions")
            self.assertEqual(body["model"],MODEL)
            self.assertFalse(body.get("stream",False))
            names={t["function"]["name"] for t in body["tools"]}
            self.assertIn("read_source",names)
            self.assertIn("propose_replacement",names)
            n=calls.count("infer")
            calls.append("infer")
            if n==0:
                name,args="read_source",{"path":"a.py"}
            elif n==1:
                self.assertTrue(any(m["role"]=="tool" and "answer = 1" in m["content"] for m in body["messages"]))
                name,args="propose_replacement",{"path":"a.py","content":"answer = 2\n"}
            else:
                name=None
            message={"role":"assistant","content":"Done" if name is None else None}
            if name:
                message["tool_calls"]=[{"id":"call_"+str(n),"type":"function","function":{"name":name,"arguments":json.dumps(args)}}]
            return httpx.Response(200,json={"id":"mock-"+str(n),"object":"chat.completion","created":1,"model":MODEL,"choices":[{"index":0,"message":message,"finish_reason":"tool_calls" if name else "stop"}],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120}})
        result=run(cfg,token,transport=httpx.MockTransport(broker))
        self.assertEqual(result["replacements"],{"a.py":"answer = 2\n"})
        self.assertEqual(calls,["infer","read","infer","infer"])

if __name__=="__main__":
    unittest.main()
