defmodule SymphonyElixir.Sesh.ReleaseTest do
  # The policy is global state: this file installs one that lists sesh.release@1 and restores the default.
  use ExUnit.Case, async: false
  alias SymphonyElixir.Sesh.{Execution, Policy}
  alias SymphonyElixir.TestSeshPolicy

  @hash "sha256:" <> String.duplicate("a", 64)
  @nonce String.duplicate("b", 32)
  @receipt %{"service" => "symphony", "id" => 30, "claim_id" => 4, "ready_revision" => 2, "text_hash" => @hash, "nonce" => @nonce, "expires_at" => "2026-12-17T18:00:00Z"}

  defp with_release_grant do
    doc = TestSeshPolicy.document()
    grants = ["sesh.claim@1", "sesh.release@1", "sesh.submit@1", "sesh.tickets@1"]
    {:ok, policy} = Policy.from_text(Jason.encode!(put_in(doc, ["service", "grants"], grants)))
    Policy.configure(policy)
    on_exit(&TestSeshPolicy.install/0)
  end

  defp answer(result), do: {:ok, %{status: 200, body: %{"ok" => true, "capability" => "sesh.release", "result" => result}}}
  defp confirmed(extra \\ %{}), do: answer(Map.merge(%{"id" => 30, "claim_id" => 4, "ready_revision" => 2, "released" => true}, extra))
  defp opts(post), do: [auth: fn -> {:ok, "service-token"} end, post: post]
  defp release(receipt, reason, o), do: Execution.release(receipt, reason, o)
  defp no_network, do: [auth: fn -> flunk("no auth") end, post: fn _, _ -> flunk("no request") end]

  describe "with sesh.release@1 in the policy" do
    setup do
      with_release_grant()
      :ok
    end

    test "a release is one exact sentence, sent with an idempotency key, and confirmed only for this claim" do
      parent = self()

      post = fn url, o ->
        send(parent, {:request, url, o[:json].sentence, o[:headers], o[:retry], o[:redirect]})
        confirmed()
      end

      assert {:ok, true} = release(@receipt, "worker_patch_budget", opts(post))

      assert_receive {:request, "https://connect.montymi.com/rest/v1/capabilities/sesh.release/invoke", sentence, headers, false, false}
      assert sentence == "release ticket #30 revision 2 hash #{@hash} nonce #{@nonce} reason worker_patch_budget"
      key = :crypto.hash(:sha256, sentence) |> Base.encode16(case: :lower)
      assert headers == [{"authorization", "Bearer service-token"}, {"idempotency-key", key}]
    end

    test "an answer for another claim, or one that does not say released, is unconfirmed, never a success" do
      for result <- [%{"claim_id" => 5}, %{"id" => 31}, %{"ready_revision" => 3}, %{"released" => false}, %{"released" => "true"}] do
        post = fn _, _ -> confirmed(result) end
        assert {:error, :release_unconfirmed} = release(@receipt, "worker_failed", opts(post)), inspect(result)
      end

      assert {:error, :release_unconfirmed} =
               Execution.release(@receipt, "worker_failed", opts(fn _, _ -> answer(%{"id" => 30}) end))
    end

    test "a reason outside the fixed list, or a malformed claim, makes no request" do
      for reason <- ["anything_else", "", "worker_failed ", "WORKER_FAILED", "worker_failed reason x"] do
        assert {:error, :release_unconfirmed} = release(@receipt, reason, no_network()), inspect(reason)
      end

      assert {:error, :release_unconfirmed} = release(@receipt, nil, no_network())
      assert {:error, :release_unconfirmed} = release(%{@receipt | "claim_id" => 0}, "worker_failed", no_network())
      assert {:error, :release_unconfirmed} = release(%{@receipt | "claim_id" => "4"}, "worker_failed", no_network())
      assert {:error, :release_unconfirmed} = release(%{@receipt | "service" => "other"}, "worker_failed", no_network())
      assert {:error, :invalid_claim_binding} = release(%{@receipt | "ready_revision" => 0}, "worker_failed", no_network())
      assert {:error, :invalid_claim_binding} = release(%{@receipt | "text_hash" => "sha256:zz"}, "worker_failed", no_network())
      assert {:error, :invalid_claim_binding} = release(%{@receipt | "nonce" => "short"}, "worker_failed", no_network())
      assert {:error, :invalid_claim_binding} = release(%{@receipt | "id" => 2_147_483_648}, "worker_failed", no_network())
    end

    test "Sesh's refusal, a missing credential and a lost answer are told apart" do
      refused = fn _, _ -> {:ok, %{status: 409, body: %{}}} end
      assert {:error, {:sesh_refused, 409}} = release(@receipt, "worker_failed", opts(refused))
      odd = fn _, _ -> {:ok, %{status: 200, body: "x"}} end
      assert {:error, :sesh_transport_uncertain} = release(@receipt, "worker_failed", opts(odd))
      assert {:error, :sesh_transport_uncertain} = release(@receipt, "worker_failed", opts(fn _, _ -> {:error, :timeout} end))
      down = [auth: fn -> {:error, :down} end, post: fn _, _ -> flunk("no request") end]
      assert {:error, :sesh_auth_unavailable} = release(@receipt, "worker_failed", down)
    end

    test "the reasons are the contract's list, all lowercase words, and every one is accepted" do
      reasons = Execution.release_reasons()
      assert length(reasons) == length(Enum.uniq(reasons))
      assert Enum.all?(reasons, &Regex.match?(~r/^[a-z_]{1,64}$/, &1))

      for code <- ~w(worker_config_invalid worker_envelope_invalid worker_import_failed worker_broker_refused worker_broker_error
                     worker_broker_unreachable worker_tool_refused worker_patch_budget worker_agent_failed worker_result_too_large
                     worker_failed validation_refused proposal_invalid dispatch_failed) do
        assert code in reasons
        assert {:ok, true} = release(@receipt, code, opts(fn _, _ -> confirmed() end)), code
      end

      assert length(reasons) == 14
    end
  end

  test "without sesh.release@1 in the policy nothing is asked of Sesh" do
    assert {:error, :release_not_granted} = release(@receipt, "worker_failed", no_network())
  end

  test "without any policy a release refuses before a request" do
    Policy.reset()
    on_exit(&TestSeshPolicy.install/0)
    assert {:error, :policy_not_configured} = release(@receipt, "worker_failed", no_network())
  end
end
