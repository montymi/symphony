defmodule SymphonyElixir.Sesh.ReportTest do
  # The policy is global state: this file installs one that lists sesh.report@1 and restores the default.
  use ExUnit.Case, async: false
  alias SymphonyElixir.Sesh.{Execution, Policy}
  alias SymphonyElixir.TestSeshPolicy

  @hash "sha256:" <> String.duplicate("a", 64)
  @nonce String.duplicate("b", 32)
  @receipt %{"service" => "symphony", "id" => 30, "claim_id" => 4, "ready_revision" => 2, "text_hash" => @hash, "nonce" => @nonce, "expires_at" => "2026-12-17T18:00:00Z"}
  @rows "F1 likely_false guard reach=signed_in impact=none unchecked=callers guard@app/a.py:12; F2 duplicate F1 reach=anyone impact=none unchecked=callers"

  defp with_report_grant do
    doc = TestSeshPolicy.document()
    grants = ["sesh.claim@1", "sesh.release@1", "sesh.report@1", "sesh.submit@1", "sesh.tickets@1"]
    {:ok, policy} = Policy.from_text(Jason.encode!(put_in(doc, ["service", "grants"], grants)))
    Policy.configure(policy)
    on_exit(&TestSeshPolicy.install/0)
  end

  defp confirmed(extra \\ %{}) do
    result = Map.merge(%{"id" => 30, "claim_id" => 4, "ready_revision" => 2, "reported" => true}, extra)
    {:ok, %{status: 200, body: %{"ok" => true, "capability" => "sesh.report", "result" => result}}}
  end

  defp opts(post), do: [auth: fn -> {:ok, "service-token"} end, post: post]
  defp no_network, do: [auth: fn -> flunk("no auth") end, post: fn _, _ -> flunk("no request") end]

  describe "with sesh.report@1 in the policy" do
    setup do
      with_report_grant()
      :ok
    end

    test "a report is one exact sentence, and every attempt has its own idempotency key" do
      parent = self()

      post = fn url, o ->
        send(parent, {:request, url, o[:json].sentence, Map.new(o[:headers])["idempotency-key"]})
        confirmed()
      end

      assert {:ok, true} = Execution.report(@receipt, @rows, opts(post))
      assert {:ok, true} = Execution.report(@receipt, @rows, opts(post))
      sentence = "report ticket #30 revision 2 hash #{@hash} nonce #{@nonce} \"#{@rows}\""
      assert_receive {:request, "https://connect.montymi.com/rest/v1/capabilities/sesh.report/invoke", ^sentence, first}
      assert_receive {:request, _, ^sentence, second}
      assert first != second and Regex.match?(~r/^[0-9a-f]{64}$/, first)
    end

    test "text that is not rows, or is too long, makes no request" do
      for rows <- ["", "all fine", @rows <> "\n", @rows <> "\" pr x", "F1 é", "F1 " <> String.duplicate("a", 3600), nil, 5] do
        assert {:error, :report_unconfirmed} = Execution.report(@receipt, rows, no_network()), inspect(rows)
      end

      assert {:error, :report_unconfirmed} = Execution.report(%{@receipt | "claim_id" => 0}, @rows, no_network())
      assert {:error, :report_unconfirmed} = Execution.report(%{@receipt | "service" => "other"}, @rows, no_network())
      assert {:error, :invalid_claim_binding} = Execution.report(%{@receipt | "nonce" => "short"}, @rows, no_network())
    end

    test "an answer for another claim is unconfirmed" do
      for extra <- [%{"claim_id" => 5}, %{"id" => 31}, %{"ready_revision" => 3}, %{"reported" => false}] do
        assert {:error, :report_unconfirmed} = Execution.report(@receipt, @rows, opts(fn _, _ -> confirmed(extra) end)), inspect(extra)
      end
    end

    test "only an answer that says no is a refusal; the rest may have written" do
      answer = fn status, body -> opts(fn _, _ -> {:ok, %{status: status, body: body}} end) end

      for status <- [400, 401, 403, 404, 409, 422] do
        assert {:error, {:sesh_refused, ^status}} = Execution.report(@receipt, @rows, answer.(status, %{"error" => %{"code" => "refused"}})), "#{status}"
      end

      for status <- [302, 408, 425, 429, 500, 502, 503, 504] do
        assert {:error, :sesh_transport_uncertain} = Execution.report(@receipt, @rows, answer.(status, "")), "#{status}"
      end

      running = %{"error" => %{"code" => "idempotency_in_progress"}}
      assert {:error, :sesh_transport_uncertain} = Execution.report(@receipt, @rows, answer.(409, running))
      assert {:error, :sesh_transport_uncertain} = Execution.release(@receipt, "worker_failed", answer.(502, ""))
    end
  end

  test "without sesh.report@1 in the policy nothing is asked of Sesh" do
    assert {:error, :report_not_granted} = Execution.report(@receipt, @rows, no_network())
  end
end
