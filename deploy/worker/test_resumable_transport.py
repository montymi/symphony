import json
import unittest
import httpx
from deepagents_worker import resumable_transport, MODEL_RETRIES


class ReconnectTransportTest(unittest.TestCase):
    def client(self, handler, timeout=5):
        self.now = 1000.0
        self.transport = resumable_transport(httpx.MockTransport(handler), timeout=timeout,
                                            clock=lambda: self.now, pause=lambda seconds: setattr(self, "now", self.now+seconds))
        return httpx.Client(transport=self.transport)

    def test_lost_ack_and_poll_connection_reuse_one_id_and_return_same_result(self):
        seen = []
        reply = {"model": "test", "choices": [{"message": {"role": "assistant", "content": "ok"}}]}

        def handle(request):
            body = json.loads(request.read())
            seen.append(body)
            if len(seen) in (1, 3):
                raise httpx.ReadError("disconnected")
            if len(seen) == 2:
                return httpx.Response(202, json={"symphony_call_id": body["symphony_call_id"], "state": "dispatched", "deadline": 1005000})
            return httpx.Response(200, json=reply)

        with self.client(handle) as client:
            response = client.post("https://broker.example/runs/r/v1/chat/completions", json={"model": "test", "messages": []})
        self.assertEqual(response.json(), reply)
        self.assertEqual(len({b["symphony_call_id"] for b in seen}), 1)
        self.assertEqual(seen[0], seen[1])
        self.assertEqual(set(seen[2]), {"symphony_call_id", "symphony_poll"})
        self.assertEqual(seen[2], seen[3])
        self.assertEqual(MODEL_RETRIES, 0)

    def test_broker_deadline_stops_polling(self):
        seen = []

        def handle(request):
            body = json.loads(request.read()); seen.append(body)
            return httpx.Response(202, json={"symphony_call_id": body["symphony_call_id"], "state": "dispatched", "deadline": 1001000})

        with self.client(handle) as client:
            with self.assertRaises(httpx.ReadTimeout):
                client.post("https://broker.example/chat/completions", json={"model": "test"})
        self.assertEqual(len(seen), 1)

    def test_hard_refusal_unknown_and_conflict_are_never_retried(self):
        for status in (403, 409, 410, 422):
            seen = []
            with self.client(lambda req: (seen.append(req) or httpx.Response(status, json={"error": "refused"}))) as client:
                response = client.post("https://broker.example/chat/completions", json={"model": "test"})
            self.assertEqual(response.status_code, status)
            self.assertEqual(len(seen), 1)

    def test_unknown_initial_ack_has_a_local_time_bound(self):
        with self.client(lambda req: httpx.Response(502), timeout=2) as client:
            with self.assertRaises(httpx.ReadTimeout):
                client.post("https://broker.example/chat/completions", json={"model": "test"})
        self.assertEqual(self.now, 1002)

    def test_repository_operations_are_forwarded_without_model_protocol(self):
        seen = []
        with self.client(lambda req: (seen.append(json.loads(req.read())) or httpx.Response(200, json={"result": "file"}))) as client:
            self.assertEqual(client.post("https://broker.example/v1/operation", json={"kind": "repo.read"}).json(), {"result": "file"})
        self.assertEqual(seen, [{"kind": "repo.read"}])


if __name__ == "__main__":
    unittest.main()
