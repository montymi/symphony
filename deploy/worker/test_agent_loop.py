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
            self.assertRegex(body["symphony_call_id"], r"^[0-9a-f]{32}$")
            self.assertFalse(body.get("stream",False))
            names={t["function"]["name"] for t in body["tools"]}
            self.assertIn("read_source",names)
            self.assertIn("propose_edit",names)
            n=calls.count("infer")
            calls.append("infer")
            if n==0:
                roles=[m["role"] for m in body["messages"]]
                self.assertIn("tool",roles)  # the scope arrives as read_source results...
                self.assertTrue(all("answer = 1" not in str(m["content"]) for m in body["messages"] if m["role"]=="user"))  # ...never as a user message
            if n==0:
                name,args="read_source",{"path":"a.py"}
            elif n==1:
                self.assertTrue(any(m["role"]=="tool" and "answer = 1" in m["content"] for m in body["messages"]))
                name,args="propose_edit",{"path":"a.py","old":"answer = 1","new":"answer = 2"}
            else:
                name=None
            message={"role":"assistant","content":"Done" if name is None else None}
            if name:
                message["tool_calls"]=[{"id":"call_"+str(n),"type":"function","function":{"name":name,"arguments":json.dumps(args)}}]
            return httpx.Response(200,json={"id":"mock-"+str(n),"object":"chat.completion","created":1,"model":MODEL,"choices":[{"index":0,"message":message,"finish_reason":"tool_calls" if name else "stop"}],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120}})
        result=run(cfg,token,transport=httpx.MockTransport(broker))
        self.assertEqual(result["edits"],[{"path":"a.py","old":"answer = 1","new":"answer = 2"}])
        self.assertEqual(calls,["read","infer","infer","infer"])  # the scope is read once, before the first model call

    def test_signed_discovery_lists_then_reads_context_without_promoting_to_writes(self):
        token = "c"*64
        cfg = dict(broker="https://broker.example.com",run="sesh-"+"a"*64,
                   repo="montymi/sesh",commit="b"*40,task="Use context to change answer",
                   files=["a.py"], readMode="repository")
        operations, model_calls = [], []
        steps = [("list_source", {"path":"."}),
                 ("read_source", {"path":"context.py"}),
                 ("propose_edit", {"path":"context.py","old":"helper","new":"bad"}),
                 ("propose_edit", {"path":"a.py","old":"answer = 1","new":"answer = 2"})]
        def broker(req):
            body = json.loads(req.content)
            if req.url.path == "/v1/operation":
                operations.append((body["kind"], body["path"]))
                value = {"a.py":"answer = 1", ".":'{"entries":[{"name":"context.py"}]}',
                         "context.py":"helper"}[body["path"]]
                return httpx.Response(200, json={"result":value})
            i = len(model_calls)
            model_calls.append(body)
            if i == 0:
                self.assertIn("list_source", {t["function"]["name"] for t in body["tools"]})
            if i == 3:
                self.assertTrue(any(m["role"]=="tool" and "outside the approved write scope" in m["content"]
                                    for m in body["messages"]))
            message = {"role":"assistant","content":None if i < len(steps) else "Done"}
            if i < len(steps):
                name, args = steps[i]
                message["tool_calls"]=[{"id":"discovery"+str(i),"type":"function","function":{"name":name,"arguments":json.dumps(args)}}]
            return httpx.Response(200,json={"id":"m"+str(i),"object":"chat.completion","created":1,"model":MODEL,
                "choices":[{"index":0,"message":message,"finish_reason":"tool_calls" if i < len(steps) else "stop"}],
                "usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}})
        result = run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(operations,[("repo.read","a.py"),("repo.list","."),("repo.read","context.py")])
        self.assertEqual(result["edits"],[{"path":"a.py","old":"answer = 1","new":"answer = 2"}])

    def test_an_empty_reply_that_ran_out_of_room_is_asked_again(self):
        """Rev 5, call 16: finish "length", no text, no tool call. The run must go on, not end."""
        token="c"*64
        cfg=dict(broker="https://broker.example.com",run="sesh-"+"a"*64,
                 repo="montymi/sesh",commit="b"*40,task="Change answer from 1 to 2",files=["a.py"])
        seen=[]
        def broker(req):
            body=json.loads(req.content)
            if req.url.path=="/v1/operation":
                return httpx.Response(200,json={"result":"answer = 1\n"})
            n=len(seen)
            seen.append([m["role"] for m in body["messages"]])
            if n==0:
                message,finish={"role":"assistant","content":""},"length"
            elif n==1:
                self.assertIn("ended before it said anything",json.dumps(body["messages"][-1]))
                message,finish={"role":"assistant","content":None,"tool_calls":[{"id":"c1","type":"function","function":{"name":"read_source","arguments":json.dumps({"path":"a.py"})}}]},"tool_calls"
            elif n==2:
                message,finish={"role":"assistant","content":None,"tool_calls":[{"id":"c2","type":"function","function":{"name":"propose_edit","arguments":json.dumps({"path":"a.py","old":"answer = 1","new":"answer = 2"})}}]},"tool_calls"
            else:
                message,finish={"role":"assistant","content":"Done"},"stop"
            return httpx.Response(200,json={"id":"m"+str(n),"object":"chat.completion","created":1,"model":MODEL,"choices":[{"index":0,"message":message,"finish_reason":finish}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}})
        result=run(cfg,token,transport=httpx.MockTransport(broker))
        self.assertEqual(result["edits"],[{"path":"a.py","old":"answer = 1","new":"answer = 2"}])
        self.assertGreaterEqual(len(seen),3)

    def _scripted(self, steps, files=("a.py",), source="answer = 1\n"):
        """A step is one (tool, args) pair or a list of calls in the same reply."""
        token = "c"*64
        cfg = dict(broker="https://broker.example.com", run="sesh-"+"a"*64, repo="montymi/sesh", commit="b"*40,
                   task="Change it", files=list(files))
        seen = {"infer": 0, "replies": []}
        def broker(req):
            body = json.loads(req.content)
            if req.url.path == "/v1/operation":
                return httpx.Response(200, json={"result": source})
            for m in body["messages"]:
                if m["role"] == "tool" and m["content"] not in seen["replies"]:
                    seen["replies"].append(m["content"])
            n = seen["infer"]
            seen["infer"] += 1
            message = {"role": "assistant", "content": "Done"}
            if n < len(steps):
                calls = steps[n] if isinstance(steps[n], list) else [steps[n]]
                message = {"role": "assistant", "content": None, "tool_calls": [
                    {"id": "call_%d_%d" % (n, i), "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
                    for i, (name, args) in enumerate(calls)]}
            return httpx.Response(200, json={"id": "m%d" % n, "object": "chat.completion", "created": 1, "model": MODEL,
                "choices": [{"index": 0, "message": message, "finish_reason": "stop" if n >= len(steps) else "tool_calls"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}})
        return cfg, token, broker, seen

    def test_batch_preserves_read_then_edit_and_dependent_edits_across_turns(self):
        from itertools import count
        from threading import Event
        from unittest.mock import patch
        from deepagents_worker import Guard

        read = ("read_source", {"path": "a.py"})
        edits = [{"path": "a.py", "old": "answer = %d" % i, "new": "answer = %d" % (i+1)}
                 for i in range(1, 4)]
        cfg, token, fallback, seen = self._scripted([
            [read, ("propose_edit", edits[0]), ("propose_edit", edits[1])],
            read, ("propose_edit", edits[2]), read,
        ])
        reads = []
        def broker(req):
            if req.url.path == "/v1/operation":
                reads.append(json.loads(req.content)["path"])
                if len(reads) == 1:
                    return httpx.Response(502)  # Preload unavailable. The explicit read must run first.
            return fallback(req)

        # Give later tools a chance to overtake the first one before the guard lock.
        # A lock alone protects state but does not enforce the order of a batch.
        original, completed, calls = Guard.call, Event(), count()
        def delayed(guard, action, done=None):
            if next(calls) == 0:
                completed.wait(0.25)
            result = original(guard, action, done)
            completed.set()
            return result

        with patch.object(Guard, "call", delayed):
            result = run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(result["edits"], edits)
        self.assertEqual(reads, ["a.py", "a.py"])
        self.assertIn("answer = 3\n", seen["replies"])
        self.assertIn("answer = 4\n", seen["replies"])
        self.assertFalse(any(r.startswith("Refused:") for r in seen["replies"]))

    def test_mixed_refusals_and_a_success_repeated_in_model_replies_stop_the_loop(self):
        from deepagents_worker import MAX_SAME_REFUSALS, ToolError, exit_code, EXIT

        # Real tool handlers and PatientChat reply boundaries; the broker is entirely scripted.
        missing = ("propose_edit", {"path": "a.py", "old": "absent", "new": "2"})
        outside = ("read_source", {"path": "outside.py"})
        read = ("read_source", {"path": "a.py"})
        batch = [missing, read, outside, missing]
        cfg, token, broker, seen = self._scripted([batch] * (MAX_SAME_REFUSALS + 1))
        with self.assertRaisesRegex(ToolError, "too many refused tool calls") as caught:
            run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(exit_code(caught.exception), EXIT["tool"])
        self.assertEqual(seen["infer"], MAX_SAME_REFUSALS + 1)
        self.assertTrue(any("old text not found" in r for r in seen["replies"]))
        self.assertTrue(any("file outside scope" in r for r in seen["replies"]))

    def test_productive_batches_with_repeated_refusals_can_finish_the_proposal(self):
        # Each batch makes a distinct valid edit; put the error first to test the threshold boundary.
        bad = ("propose_edit", {"path": "a.py", "old": "absent", "new": "x"})
        steps = [[bad, ("propose_edit", {"path": "a.py", "old": "answer = %d\n" % i,
                                       "new": "answer = %d\n" % (i + 1)})] for i in range(1, 10)]
        cfg, token, broker, seen = self._scripted(steps)
        result = run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(len(result["edits"]), 9)
        self.assertEqual(seen["infer"], 10)

    def test_oscillating_edits_do_not_keep_a_refusal_loop_alive(self):
        from deepagents_worker import MAX_SAME_REFUSALS, ToolError
        bad = ("propose_edit", {"path": "a.py", "old": "absent", "new": "x"})
        steps = [[bad, ("propose_edit", {"path": "a.py", "old": "answer = %d\n" % (1 + i % 2),
                                        "new": "answer = %d\n" % (2 - i % 2)})] for i in range(12)]
        cfg, token, broker, seen = self._scripted(steps)
        with self.assertRaisesRegex(ToolError, "too many refused"):
            run(cfg, token, transport=httpx.MockTransport(broker))
        # The first novel state is allowed. Going back and forth is not new progress.
        self.assertEqual(seen["infer"], MAX_SAME_REFUSALS + 2)

    def test_hard_refusal_cap_prevents_a_queued_sibling_edit_from_being_journaled(self):
        from unittest.mock import patch
        from deepagents_worker import Guard, ToolError

        cfg, token, fallback, seen = self._scripted([[
            ("read_source", {"path": "missing.py"}),
            ("read_source", {"path": "missing.py"}),
            ("propose_edit", {"path": "a.py", "old": "answer = 1", "new": "answer = 2"}),
        ]])
        cfg["proposalJournal"] = True
        saves = []
        def broker(req):
            body = json.loads(req.content)
            if req.url.path == "/v1/operation":
                if body["kind"] == "proposal.resume":
                    return httpx.Response(200, json={"seq": 0, "head": "a"*64, "parent": None, "dropped": 0,
                                                      "state": {"edits": [], "newFiles": {}}})
                if body["kind"] == "proposal.save":
                    saves.append(body["proposal"])
                    return httpx.Response(200, json={"seq": body["seq"], "head": "b"*64})
            return fallback(req)
        def small_guard(*args, **kwargs):
            return Guard(*args, limit=1, **kwargs)
        with patch("deepagents_worker.Guard", small_guard):
            with self.assertRaisesRegex(ToolError, "too many refused"):
                run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(saves, [])
        self.assertEqual(seen["infer"], 1)

    def test_repeated_framework_argument_refusals_use_the_guard_budget(self):
        from deepagents_worker import MAX_SAME_REFUSALS, ToolError
        cfg, token, broker, seen = self._scripted([("read_source", {})] * (MAX_SAME_REFUSALS + 3))
        with self.assertRaisesRegex(ToolError, "too many refused"):
            run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(seen["infer"], MAX_SAME_REFUSALS + 1)
        self.assertTrue(any("Field required" in r for r in seen["replies"]))

    def test_refused_check_rounds_use_the_same_guard_without_running_checks(self):
        from deepagents_worker import MAX_SAME_REFUSALS, ToolError
        cfg, token, fallback, seen = self._scripted([("run_checks", {})] * (MAX_SAME_REFUSALS + 3))
        cfg["repairRounds"] = 1
        refused = []
        def broker(req):
            body = json.loads(req.content)
            if req.url.path == "/v1/operation" and body.get("kind") == "checks.start":
                refused.append(body)
                return httpx.Response(200, json={"status": "refused", "reason": "rounds"})
            return fallback(req)
        with self.assertRaisesRegex(ToolError, "too many refused"):
            run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(seen["infer"], MAX_SAME_REFUSALS + 1)
        self.assertEqual(len(refused), MAX_SAME_REFUSALS + 1)
        self.assertTrue(any("all of your check rounds" in r for r in seen["replies"]))

    def test_framework_and_worker_refusals_share_one_absolute_cap(self):
        from unittest.mock import patch
        from deepagents_worker import Guard, ToolError
        cfg, token, broker, seen = self._scripted([[
            ("read_source", {}),                       # schema refusal, before the tool handler
            ("read_source", {"path": "missing.py"}),   # worker refusal
            ("read_source", {}),                       # both must count toward the same cap
        ]])
        def small_guard(*args, **kwargs):
            return Guard(*args, limit=2, **kwargs)
        with patch("deepagents_worker.Guard", small_guard):
            with self.assertRaisesRegex(ToolError, "too many refused"):
                run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(seen["infer"], 1)

    def test_framework_and_check_refusals_can_be_corrected_without_losing_results(self):
        from unittest.mock import patch
        steps = [("read_source", {}), ("not_a_worker_tool", {}), ("read_source", {"path": "a.py"}),
                 ("run_checks", {}), ("run_checks", {}), ("propose_edit", {
                     "path": "a.py", "old": "answer = 1", "new": "answer = 2"})]
        cfg, token, fallback, seen = self._scripted(steps)
        cfg["repairRounds"] = 1
        starts = []
        def broker(req):
            body = json.loads(req.content)
            if req.url.path == "/v1/operation":
                if body.get("kind") == "checks.start":
                    starts.append(body)
                    return httpx.Response(200, json={"status": "refused", "reason": "busy"} if len(starts) == 1
                                          else {"status": "started", "id": "1"})
                if body.get("kind") == "checks.poll":
                    return httpx.Response(200, json={"status": "done", "report": {"text": "Checks passed."}})
            return fallback(req)
        with patch("deepagents_worker.CHECK_POLL_SECONDS", 0):
            result = run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(result["edits"], [{"path": "a.py", "old": "answer = 1", "new": "answer = 2"}])
        self.assertEqual(len(starts), 2)
        self.assertTrue(any("Field required" in r for r in seen["replies"]))
        self.assertTrue(any("not a valid tool" in r for r in seen["replies"]))
        self.assertTrue(any("already in progress" in r for r in seen["replies"]))
        self.assertIn("Checks passed.", seen["replies"])

    def test_the_common_edit_argument_names_are_accepted(self):
        cfg, token, broker, seen = self._scripted(
            [("propose_edit", {"path": "a.py", "old_string": "answer = 1", "new_string": "answer = 2"})])
        result = run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(result["edits"], [{"path": "a.py", "old": "answer = 1", "new": "answer = 2"}])
        self.assertTrue(any("Patch budget:" in r and "bytes used" in r for r in seen["replies"]))

    def test_a_run_that_hit_the_patch_budget_fails_instead_of_returning_a_partial_proposal(self):
        from deepagents_worker import ToolError, exit_code, EXIT
        big = "x" * 16000
        source = "".join("L%d\n" % i for i in range(100))
        # 70 edits of 16,000 bytes each is over the 1,000,000 byte result budget, so the run must end as a budget stop
        steps = [("propose_edit", {"path": "a.py", "old": "L%d\n" % i, "new": big + "\n"}) for i in range(70)]
        cfg, token, broker, seen = self._scripted(steps, source=source)
        with self.assertRaises(ToolError) as caught:
            run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertIn("patch budget", str(caught.exception))
        self.assertEqual(exit_code(caught.exception), EXIT["patch_budget"])
        self.assertTrue(any(r.startswith("Refused: patch budget exhausted (") for r in seen["replies"]))

    def test_the_agent_is_offered_only_the_workers_tools_and_grep_source_searches_what_was_read(self):
        cfg, token, broker, seen = self._scripted(
            [("grep_source", {"pattern": "answer"}),
             ("propose_edit", {"path": "a.py", "old": "answer = 1", "new": "answer = 2"}),
             ("grep_source", {"pattern": "answer = 2"}),
             ("grep_source", {"pattern": "answer", "path": "zzz/"}),
             ("grep", {"pattern": "answer"})])         # the framework's own grep is not offered; a call to it cannot be served
        tools = []
        inner = broker
        def spy(req):
            if req.url.path != "/v1/operation":
                tools.append(sorted(t["function"]["name"] for t in json.loads(req.content)["tools"]))
            return inner(req)
        try:
            run(cfg, token, transport=httpx.MockTransport(spy))
        except Exception:
            pass                                          # the unserved grep call may end the run; the earlier replies are what is checked
        self.assertEqual(tools[0], ["grep_source", "propose_edit", "propose_new_file", "read_source", "request_scope", "submit_plan"])
        replies = seen["replies"]
        self.assertTrue(any(r == "a.py:1: answer = 1" for r in replies), replies)               # the preloaded file, searched
        self.assertTrue(any(r == "a.py:1: answer = 2" for r in replies), replies)               # and as the agent's edit left it
        self.assertTrue(any(r.startswith("No matches in the 0 files") for r in replies), replies)


    def test_a_scope_request_ends_the_run_at_once(self):
        from deepagents_worker import ScopeNeeded, exit_code, EXIT
        cfg, token, broker, seen = self._scripted(
            [("request_scope", {"paths": ["b_test.py"], "reason": "the existing test must change"}),
             ("propose_edit", {"path": "a.py", "old": "answer = 1", "new": "answer = 2"})])
        with self.assertRaises(ScopeNeeded) as caught:
            run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(exit_code(caught.exception), EXIT["scope"])
        self.assertEqual(seen["infer"], 1)          # no further model call: nothing to loop on

    def test_a_plan_inside_the_approved_files_is_recorded_and_one_outside_names_what_is_missing(self):
        cfg, token, broker, seen = self._scripted(
            [("submit_plan", {"files": ["a.py", "b_test.py", "c.py"], "steps": ["change the answer", "fix its test"]}),
             ("submit_plan", {"files": ["../etc"], "steps": ["escape"]}),
             ("submit_plan", {"files": ["a.py"], "steps": []}),
             ("submit_plan", {"files": ["a.py", "a.py"], "steps": ["change the answer"]}),
             ("propose_edit", {"path": "a.py", "old": "answer = 1", "new": "answer = 2"})])
        result = run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(len(result["edits"]), 1)       # a refused plan is corrected, never the end of the run
        replies = seen["replies"]
        self.assertTrue(any("not approved: b_test.py, c.py. Call request_scope" in r for r in replies), replies)
        self.assertTrue(any("plain relative file paths" in r for r in replies), replies)
        self.assertTrue(any("1 to 12 short steps" in r for r in replies), replies)
        self.assertTrue(any(r == "Plan recorded: 1 files, 1 steps, all inside the approved files. Carry it out." for r in replies), replies)

    def test_a_plan_that_needs_more_leads_to_a_scope_request_before_any_edit(self):
        from deepagents_worker import ScopeNeeded
        cfg, token, broker, seen = self._scripted(
            [("submit_plan", {"files": ["a.py", "b_test.py"], "steps": ["change the answer", "fix its test"]}),
             ("request_scope", {"paths": ["b_test.py"], "reason": "the existing test must change"}),
             ("propose_edit", {"path": "a.py", "old": "answer = 1", "new": "answer = 2"})])
        with self.assertRaises(ScopeNeeded):
            run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertFalse(any(r.startswith("Recorded for controller review") for r in seen["replies"]), seen["replies"])

    def test_a_bad_scope_request_is_refused_and_the_agent_carries_on(self):
        cfg, token, broker, seen = self._scripted(
            [("request_scope", {"paths": ["a.py"], "reason": "already mine"}),
             ("request_scope", {"paths": ["../etc"], "reason": "escape"}),
             ("propose_edit", {"path": "a.py", "old": "answer = 1", "new": "answer = 2"})])
        result = run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(len(result["edits"]), 1)
        self.assertTrue(any("already approved" in r for r in seen["replies"]), seen["replies"])

    def test_resumed_proposal_is_streamed_with_stable_sequence_after_lost_ack(self):
        cfg, token, fallback, seen = self._scripted(
            [("propose_edit", {"path": "a.py", "old": "answer = 2", "new": "answer = 3"})])
        cfg["proposalJournal"] = True
        saves = []
        def broker(req):
            body = json.loads(req.content)
            if req.url.path == "/v1/operation":
                if body["kind"] == "proposal.resume":
                    return httpx.Response(200, json={"seq": 0, "head": "a"*64, "parent": "sesh-"+"d"*64, "dropped": 0,
                        "state": {"edits": [{"path": "a.py", "old": "answer = 1", "new": "answer = 2"}], "newFiles": {}}})
                if body["kind"] == "proposal.save":
                    saves.append(body)
                    if len(saves) == 1:
                        return httpx.Response(502, json={"error": "lost acknowledgement"})
                    return httpx.Response(200, json={"seq": 1, "head": "b"*64, "replayed": True})
            else:
                if seen["infer"] == 0:
                    self.assertTrue(any(m["role"] == "tool" and "answer = 2" in m["content"] for m in body["messages"]))
            return fallback(req)
        result = run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(saves[0], saves[1])
        self.assertEqual(saves[0]["proposal"], {"kind": "edit", "path": "a.py", "old": "answer = 2", "new": "answer = 3"})
        self.assertEqual(result["journal"], {"seq": 1, "head": "b"*64})
        self.assertNotIn("edits", result)

    def test_resumed_new_test_accepts_incremental_edits_until_red_and_journals_whole_files(self):
        from unittest.mock import patch

        path = "test_a.py"
        inherited = "from a import answer\n\ndef test_original(): assert answer > 0\n"
        addition = "\ndef test_SPEC_B1(): assert answer == 2\n"
        extended = inherited + addition
        final = extended.replace("== 2", "== 3")
        fix = {"path": "a.py", "old": "answer = 1", "new": "answer = 3"}
        cfg, token, fallback, seen = self._scripted([
            [("read_source", {"path": path}),
             ("propose_edit", {"path": path, "old": "answer > 0\n", "new": "answer > 0\n" + addition})],
            ("read_source", {"path": path}),
            ("propose_edit", {"path": path, "old": "== 2", "new": "== 3"}),
            ("read_source", {"path": path}),
            ("run_checks", {}),
            ("propose_edit", {"path": path, "old": "== 3", "new": "> 0"}),
            ("propose_edit", fix),
        ])
        cfg.update(proposalJournal=True, newFiles=[path], repairRounds=3,
                   task="Refine\n\nSymphony-Spec/1 " + cfg["commit"] +
                   "\nPRD Right answer\nDesign Show three\nTechnical Return three\n"
                   "B1 | a.py | test_a.py | Given one When evaluating Then return three")
        saves, snapshots, reads = [], [], []

        def broker(req):
            body = json.loads(req.content)
            kind = body.get("kind")
            if kind == "proposal.resume":
                return httpx.Response(200, json={"seq": 0, "head": "a"*64, "parent": "sesh-"+"d"*64,
                    "dropped": 0, "state": {"edits": [], "newFiles": {path: inherited}}})
            if kind == "proposal.save":
                saves.append((body["seq"], body["proposal"]))
                return httpx.Response(200, json={"seq": body["seq"], "head": "b"*64})
            if kind == "checks.start":
                snapshots.append(body["state"])
                return httpx.Response(200, json={"status": "started", "id": "1"})
            if kind == "checks.poll":
                return httpx.Response(200, json={"status": "done", "report": {"text": "RED recorded. Implement."}})
            if kind == "repo.read":
                reads.append(body["path"])
            return fallback(req)

        with patch("deepagents_worker.CHECK_POLL_SECONDS", 0):
            result = run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(reads, ["a.py"])
        self.assertEqual(snapshots, [{"edits": [], "newFiles": {path: final}}])
        self.assertEqual(saves, [(1, {"kind": "new_file", "path": path, "content": extended}),
                                 (2, {"kind": "new_file", "path": path, "content": final}),
                                 # A test edit after RED is saved; the controller makes it fail again before it counts.
                                 (3, {"kind": "new_file", "path": path, "content": final.replace("== 3", "> 0")}),
                                 (4, {"kind": "edit", **fix})])
        self.assertIn(final, seen["replies"])
        self.assertEqual(result["journal"], {"seq": 4, "head": "b"*64})

    def test_refused_journal_acknowledgement_never_returns_a_completion(self):
        cfg, token, fallback, seen = self._scripted(
            [("propose_edit", {"path": "a.py", "old": "answer = 1", "new": "answer = 2"})])
        cfg["proposalJournal"] = True
        def broker(req):
            body = json.loads(req.content)
            if req.url.path == "/v1/operation":
                if body["kind"] == "proposal.resume":
                    return httpx.Response(200, json={"seq": 0, "head": "a"*64, "parent": None, "dropped": 0,
                        "state": {"edits": [], "newFiles": {}}})
                if body["kind"] == "proposal.save":
                    return httpx.Response(403, json={"error": "refused"})
            return fallback(req)
        with self.assertRaises(Exception):
            run(cfg, token, transport=httpx.MockTransport(broker))

    def _refinement(self, steps):
        cfg, token, fallback, seen = self._scripted(steps, files=("a.py", "other.py"))
        cfg.update(proposalJournal=True, repairRounds=3, newFiles=["test_a.py"],
                   task="Refine\n\nSymphony-Spec/1 " + cfg["commit"] + " sesh-" + "e"*64 + " 96 " + "f"*40 +
                   "\nPRD Right answer\nDesign Show three\nTechnical Return three\n"
                   "B1 | a.py | test_a.py | Given one When evaluating Then return three")
        seed = {"seq": 0, "head": "a"*64, "parent": "sesh-"+"d"*64, "dropped": 0, "state": {
            "edits": [{"path": "a.py", "old": "answer = 1", "new": "answer = 2"}],
            "newFiles": {"test_a.py": "def test_SPEC_B1(): assert answer == 3\n"}}}
        seen.update(saves=[], checks=[], reads=[])

        def broker(req):
            body = json.loads(req.content)
            kind = body.get("kind")
            if kind == "proposal.resume":
                return httpx.Response(200, json=seed)
            if kind == "proposal.save":
                seen["saves"].append(body["proposal"])
                return httpx.Response(200, json={"seq": body["seq"], "head": "b"*64})
            if kind == "checks.start":
                seen["checks"].append(body["state"])
                return httpx.Response(200, json={"status": "started", "id": "1"})
            if kind == "checks.poll":
                return httpx.Response(200, json={"status": "done", "report": {"text": "Checks passed."}})
            if kind == "repo.read":
                seen["reads"].append(body["path"])
            if kind is None and not seen["infer"]:
                seen["prompt"] = next(m["content"] for m in body["messages"] if m["role"] == "system")
            return fallback(req)

        return cfg, token, httpx.MockTransport(broker), seed, seen

    def test_eleven_source_edits_in_one_red_reply_are_all_refused_and_the_agent_can_repair_tests(self):
        blocked = [("propose_edit", {"path": "a.py", "old": "answer = 2", "new": "answer = %s" % i})
                   for i in range(11)]
        cfg, token, transport, seed, seen = self._refinement([
            blocked, ("propose_edit", {"path": "test_a.py", "old": "== 3", "new": "== 4"}),
        ])
        seed["phase"] = "red"
        result = run(cfg, token, transport=transport)
        self.assertEqual(seen["saves"], [{"kind": "new_file", "path": "test_a.py",
                                         "content": "def test_SPEC_B1(): assert answer == 4\n"}])
        self.assertEqual(result["journal"]["seq"], 1)
        self.assertTrue(any("mapped tests first" in r for r in seen["replies"]))

    def test_repeated_source_edits_in_separate_red_replies_still_stop_the_loop(self):
        from deepagents_worker import MAX_SAME_REFUSALS, ToolError
        edit = ("propose_edit", {"path": "a.py", "old": "answer = 2", "new": "answer = 3"})
        cfg, token, transport, seed, seen = self._refinement([edit] * (MAX_SAME_REFUSALS + 1))
        seed["phase"] = "red"
        with self.assertRaisesRegex(ToolError, "too many refused tool calls"):
            run(cfg, token, transport=transport)
        self.assertEqual(seen["saves"], [])

    def test_green_resume_edits_only_mapped_files_and_checks_fresh_edits(self):
        from unittest.mock import patch
        first = {"path": "a.py", "old": "answer = 2", "new": "answer = 4"}
        second = {"path": "a.py", "old": "answer = 4", "new": "answer = 3"}
        cfg, token, transport, seed, seen = self._refinement([
            [("propose_edit", {"path": "test_a.py", "old": "== 3", "new": "> 0"}),
             ("propose_edit", {"path": "other.py", "old": "answer = 1", "new": "pass"}),
             ("propose_edit", first), ("propose_edit", second)],
            ("run_checks", {}),
        ])
        seed["phase"] = "green"
        with patch("deepagents_worker.CHECK_POLL_SECONDS", 0):
            result = run(cfg, token, transport=transport)
        corrected = seed["state"]["newFiles"]["test_a.py"].replace("== 3", "> 0")
        self.assertEqual(seen["saves"], [{"kind": "new_file", "path": "test_a.py", "content": corrected}]
                         + [{"kind": "edit", **edit} for edit in [first, second]])
        self.assertEqual(seen["checks"], [{"edits": seed["state"]["edits"] + [first, second],
                                           "newFiles": {"test_a.py": corrected}}])
        self.assertEqual(result["journal"]["seq"], 3)
        self.assertIn("Checks passed.", seen["replies"])
        self.assertIn("RED recorded", seen["prompt"])
        self.assertIn("Keep the regression tests", seen["prompt"])
        self.assertIn("fresh validation", seen["prompt"])
        self.assertNotIn("FIRST change only", seen["prompt"])
        self.assertNotIn("wait for RED", seen["prompt"])

    def test_red_and_legacy_refinement_seeds_keep_implementation_locked(self):
        for fields in ({"phase": "red"}, {}):
            with self.subTest(fields=fields):
                cfg, token, transport, seed, seen = self._refinement([[
                    ("propose_edit", {"path": "a.py", "old": "answer = 2", "new": "answer = 3"}),
                    ("propose_edit", {"path": "test_a.py", "old": "== 3", "new": "== 4"}),
                ]])
                seed.update(fields)
                run(cfg, token, transport=transport)
                self.assertEqual(seen["saves"], [{"kind": "new_file", "path": "test_a.py",
                                                   "content": "def test_SPEC_B1(): assert answer == 4\n"}])
                self.assertIn("wait for RED", seen["prompt"])
                if fields:
                    self.assertIn("Resume in RED", seen["prompt"])
                self.assertTrue(any("mapped tests first" in r for r in seen["replies"]))

    def test_refuse_invalid_or_out_of_context_phase_before_any_read_or_model_call(self):
        for change in ({"phase": "GREEN"}, {"phase": None}, {"phase": True}, {"phase": ["green"]},
                       {"parent": None}, {"parent": "invalid"}, {"parent": "sesh-"+"a"*64},
                       {"dropped": 1}, {"dropped": False}, {"no_contract": True}, {"no_checks": True}):
            with self.subTest(change=change):
                cfg, token, transport, seed, seen = self._refinement([])
                seed["phase"] = "green"
                if "no_contract" in change:
                    cfg["task"] = "A plain task"
                elif "no_checks" in change:
                    del cfg["repairRounds"]
                else:
                    seed.update(change)
                with self.assertRaisesRegex(ValueError, "invalid proposal journal phase"):
                    run(cfg, token, transport=transport)
                self.assertEqual((seen["reads"], seen["infer"], seen["saves"]), ([], 0, []))

    def test_contract_worker_cannot_implement_before_red(self):
        edit = ("propose_edit", {"path": "a.py", "old": "answer = 1", "new": "answer = 2"})
        regression = ("propose_edit", {"path": "test_a.py", "old": "answer = 1",
                                        "new": "def test_SPEC_B1(): assert answer == 2"})
        cfg, token, fallback, seen = self._scripted(
            [edit, regression, ("run_checks", {}), regression, edit], files=("a.py", "test_a.py"))
        cfg.update(repairRounds=3, task="Correction\n\nSymphony-Spec/1 " + cfg["commit"] +
                   "\nPRD Right answer\nDesign Show two\nTechnical Return two\n"
                   "B1 | a.py | test_a.py | Given one When evaluating Then return two")

        def broker(req):
            body = json.loads(req.content)
            if body.get("kind") == "checks.start":
                self.assertEqual(body["state"]["edits"], [regression[1]])
                return httpx.Response(200, json={"status": "started", "id": "1"})
            if body.get("kind") == "checks.poll":
                return httpx.Response(200, json={"status": "done", "report": {"text": "RED recorded. Implement."}})
            return fallback(req)

        result = run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(result["edits"], [regression[1], edit[1]])
        self.assertTrue(any("mapped tests first" in r for r in seen["replies"]))

    def test_after_red_an_approved_document_opens_and_the_last_correction_locks_the_tests(self):
        from unittest.mock import patch
        regression = ("propose_edit", {"path": "test_a.py", "old": "answer = 1", "new": "def test_SPEC_B1(): assert answer == 2"})
        document = ("propose_edit", {"path": "docs/a.md", "old": "answer = 1", "new": "The answer is two."})
        fix = ("propose_edit", {"path": "a.py", "old": "answer = 1", "new": "answer = 2"})
        tidy = ("propose_edit", {"path": "test_a.py", "old": "answer == 2", "new": "answer == 2  # tidy"})
        cfg, token, fallback, seen = self._scripted(
            [document, regression, ("run_checks", {}), document, fix, ("run_checks", {}), tidy],
            files=("a.py", "test_a.py", "docs/a.md"))
        cfg.update(repairRounds=3, task="Correction\n\nSymphony-Spec/1 " + cfg["commit"] +
                   "\nPRD Right answer\nDesign Show two\nTechnical Return two\n"
                   "B1 | a.py | test_a.py | Given one When evaluating Then return two Was return one")
        prompts = []
        reports = iter([{"text": "RED recorded. Implement."}, {"text": "Checks passed.", "testsLocked": True}])

        def broker(req):
            body = json.loads(req.content)
            if "messages" in body:
                prompts.append(next(m["content"] for m in body["messages"] if m["role"] == "system"))
            if body.get("kind") == "checks.start":
                return httpx.Response(200, json={"status": "started", "id": "1"})
            if body.get("kind") == "checks.poll":
                return httpx.Response(200, json={"status": "done", "report": next(reports)})
            return fallback(req)

        with patch("deepagents_worker.CHECK_POLL_SECONDS", 0):
            result = run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(result["edits"], [regression[1], document[1], fix[1]])
        self.assertTrue(any("no corrections left" in r for r in seen["replies"]))
        self.assertIn("BEFORE", prompts[0])
        self.assertIn("must carry its row", prompts[0])


class ContextLoopTest(unittest.TestCase):
    def test_graph_calls_are_scoped_tool_results_without_worker_supplied_repository(self):
        cfg, token, fallback, seen = AgentLoopTest()._scripted([
            ("ariadne_query", {"name": "Ticket"}),
            ("ariadne_neighbors", {"symbol": "bad:name"}),
            ("ariadne_neighbors", {"symbol": "Ticket.save"}),
            ("propose_edit", {"path": "a.py", "old": "answer = 1", "new": "answer = 2"})])
        cfg.update(contextVerbs=["query", "neighbors"], architecture="Signed evidence")
        calls = []

        def broker(req):
            body = json.loads(req.content)
            if body.get("kind") == "context.read":
                self.assertEqual(set(body), {"kind", "runId", "requestId", "name", "verb"})
                self.assertEqual(body["runId"], cfg["run"])
                calls.append((body["verb"], body["name"]))
                return httpx.Response(200, json={"result": "Ariadne data only. Mock result"})
            if req.url.path != "/v1/operation":
                offered = {t["function"]["name"] for t in body["tools"]}
                self.assertEqual({v for v in offered if v.startswith("ariadne_")}, {"ariadne_query", "ariadne_neighbors"})
                self.assertFalse(any(v.startswith("sesh") for v in offered))
            return fallback(req)

        run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(calls, [("query", "Ticket"), ("neighbors", "Ticket.save")])
        self.assertIn("Ariadne data only. Mock result", seen["replies"])
        self.assertIn("Refused: invalid graph name", seen["replies"])

    def test_discovery_tools_need_both_the_grant_and_repository_read_mode(self):
        from deepagents_worker import ConfigError, DISCOVERY_READS, validate_config
        base, *_ = AgentLoopTest()._scripted([])
        cfg = dict(base, architecture="Signed evidence", readMode="repository")
        for verb in DISCOVERY_READS:
            with self.subTest(verb=verb):
                with self.assertRaises(ConfigError):
                    validate_config(dict(base, architecture="Signed evidence", contextVerbs=[verb]))
                with self.assertRaises(ConfigError):
                    validate_config(dict(base, readMode="repository", contextVerbs=[verb]))
                validate_config(dict(cfg, contextVerbs=[verb]))
        for verbs in [["impact", "impact"], ["source"], ["history"], ["wire"], ["review"], ["diff"], ["plans"]]:
            with self.assertRaises(ConfigError):
                validate_config(dict(cfg, contextVerbs=verbs))

    def test_discovery_arguments_are_bounded_local_names(self):
        from deepagents_worker import graph_name, ToolError
        for name in ["system", "SYSTEM", "other:Ticket", "Ticket@main", "foo#2", "a~b", "/a", "a/", "../a",
                     "a//b", "a/../b", ".env", "a/.git", "a.key", "b.PEM", "a.kEy/b.py", "a.PEM/b.py", "a.",
                     "a\n", "a/"*20+"b", "x"*121]:
            with self.subTest(name=name), self.assertRaises(ToolError):
                graph_name("impact", name)
        for verb, value in [
            ("coverage", "other"), ("radar", "a"), ("xray", "b"), ("scope", ""), ("scope", "x"*401),
            ("overlap", ["a"]), ("overlap", ["a", "a"]), ("overlap", list("abcde")), ("overlap", ["a", "b~c"]),
            ("overlap", ["a", "system"]), ("overlap", ["a", "x"*121]), ("overlap", [v*100 for v in "abcd"]),
        ]:
            with self.subTest(verb=verb, value=value), self.assertRaises(ToolError):
                graph_name(verb, value)
        self.assertEqual(graph_name("scope", "x"*400), "x"*400)
        self.assertEqual(graph_name("overlap", list("abcd")), "a~b~c~d")
        self.assertEqual(graph_name("outline", "src/pkg-name"), "src/pkg-name")

    def test_discovery_reads_make_only_scoped_broker_calls_and_do_not_grant_writes(self):
        reads = [
            ("coverage", {}, ""), ("crypto", {}, ""), ("impact", {"target": "Ticket.save"}, "Ticket.save"),
            ("outline", {"folder": "src/app"}, "src/app"), ("radar", {}, ""), ("xray", {}, ""),
            ("scope", {"requirement": "send-receipt"}, "send-receipt"),
            ("overlap", {"requirements": ["send-receipt", "refund"]}, "send-receipt~refund"),
        ]
        cfg, token, fallback, seen = AgentLoopTest()._scripted(
            [("ariadne_" + verb, args) for verb, args, _ in reads] + [
                ("ariadne_impact", {"target": "system"}),
                ("propose_edit", {"path": "src/app/helper.py", "old": "a", "new": "b"})])
        cfg.update(readMode="repository", contextVerbs=[v for v, _, _ in reads], architecture="Signed evidence")
        calls = []

        def broker(req):
            body = json.loads(req.content)
            if body.get("kind") == "context.read":
                self.assertEqual(set(body), {"kind", "runId", "requestId", "name", "verb"})
                self.assertEqual(body["runId"], cfg["run"])
                calls.append((body["verb"], body["name"]))
                return httpx.Response(200, json={"result": "Ariadne data only. src/app/helper.py"})
            if req.url.path != "/v1/operation":
                offered = {t["function"]["name"] for t in body["tools"]}
                self.assertEqual({v for v in offered if v.startswith("ariadne_")}, {"ariadne_" + v for v in cfg["contextVerbs"]})
            return fallback(req)

        result = run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(calls, [(verb, name) for verb, _, name in reads])
        self.assertEqual(result["edits"], [])
        self.assertIn("Refused: invalid graph name", seen["replies"])
        self.assertTrue(any("outside the approved write scope" in text for text in seen["replies"]))

    def test_report_with_discovery_read_still_has_no_mutations(self):
        cfg, token, fallback, _ = AgentLoopTest()._scripted([("ariadne_coverage", {})])
        words = dict(reach=["unknown"], impact=["none"], unchecked=["callers"], role=["source"],
                     basis={"likely_real": ["other"], "likely_false": ["other"], "unsure": ["other"]})
        cfg.update(readMode="repository", contextVerbs=["coverage"], architecture="Signed evidence",
                   report={"rows": [dict(id="F1", path="a.py", line=1, rule="check", key="a")], "words": words})
        calls = []

        def broker(req):
            body = json.loads(req.content)
            if body.get("kind") == "context.read":
                calls.append(body["verb"])
                return httpx.Response(200, json={"result": "Ariadne data only."})
            if req.url.path != "/v1/operation":
                offered = {t["function"]["name"] for t in body["tools"]}
                self.assertIn("ariadne_coverage", offered)
                self.assertFalse({"submit_plan", "propose_edit", "propose_new_file", "request_scope", "run_checks"} & offered)
            return fallback(req)

        result = run(cfg, token, transport=httpx.MockTransport(broker))
        self.assertEqual(calls, ["coverage"])
        self.assertEqual(set(result), {"run", "repo", "commit", "verdicts", "refusals"})


if __name__ == "__main__":
    unittest.main()
