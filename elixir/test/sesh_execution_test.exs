defmodule SymphonyElixir.Sesh.ExecutionTest do
  use ExUnit.Case, async: true
  alias SymphonyElixir.Sesh.Execution
  @hash "sha256:" <> String.duplicate("a", 64)
  @pr "https://github.com/montymi/sesh/pull/7"

  test "claim verifies receipt and binds a generated nonce; submission checks confirmation" do
    parent = self()
    auth = fn -> {:ok, "service-token"} end

    post = fn url, opts ->
      key = :crypto.hash(:sha256, opts[:json].sentence) |> Base.encode16(case: :lower)
      assert opts[:headers] == [{"authorization", "Bearer service-token"}, {"idempotency-key", key}]
      assert opts[:retry] == false
      assert opts[:redirect] == false
      sentence = opts[:json].sentence
      send(parent, {:request, url, sentence})

      if String.ends_with?(url, "/sesh.claim/invoke") do
        {:ok,
         %{
           status: 200,
           body: %{
             "ok" => true,
             "capability" => "sesh.claim",
             "result" => %{"id" => 30, "claim_id" => 4, "ready_revision" => 1, "text_hash" => @hash, "expires_at" => DateTime.utc_now() |> DateTime.add(120, :second) |> DateTime.to_iso8601()}
           }
         }}
      else
        {:ok, %{status: 200, body: %{"ok" => true, "capability" => "sesh.submit", "result" => %{"id" => 30, "claim_id" => 4, "ready_revision" => 1, "pr" => @pr}}}}
      end
    end

    opts = [auth: auth, post: post]
    assert {:ok, claim} = Execution.claim(1, @hash, opts)
    nonce = claim["nonce"]
    assert Regex.match?(~r/^[0-9a-f]{32}$/, nonce)
    assert_receive {:request, "https://connect.montymi.com/rest/v1/capabilities/sesh.claim/invoke", sentence}
    assert sentence == "claim ticket #30 revision 1 hash #{@hash} nonce #{nonce}"
    assert {:ok, %{"nonce" => ^nonce, "claim_id" => 4}} = Execution.claim(1, @hash, Keyword.put(opts, :nonce, nonce))
    assert_receive {:request, "https://connect.montymi.com/rest/v1/capabilities/sesh.claim/invoke", ^sentence}
    assert {:ok, true} = Execution.submit(claim, @pr, opts)
    assert_receive {:request, "https://connect.montymi.com/rest/v1/capabilities/sesh.submit/invoke", sentence}
    assert sentence == "submit ticket #30 revision 1 hash #{@hash} nonce #{nonce} pr #{@pr}"
    assert {:error, :submission_unconfirmed} = Execution.submit(Map.put(claim, "claim_id", 5), @pr, opts)
  end

  test "invalid claim cannot make a network request" do
    auth = fn -> flunk("unexpected auth") end
    assert {:error, :invalid_claim_binding} = Execution.claim(0, @hash, auth: auth)
    assert {:error, :invalid_claim_binding} = Execution.claim(1, "wrong", auth: auth)
  end

  test "claim receipt must match exact revision and hash, with sufficient lease" do
    nonce = String.duplicate("b", 32)
    expired = DateTime.utc_now() |> DateTime.add(-60, :second) |> DateTime.to_iso8601()
    receipt = %{"id" => 30, "claim_id" => 1, "ready_revision" => 1, "text_hash" => @hash, "expires_at" => expired}
    assert {:error, :invalid_claim_receipt} = Execution.claim_receipt(receipt, 1, @hash, nonce)
    assert {:error, :invalid_claim_receipt} = Execution.claim_receipt(receipt, 2, @hash, nonce)
  end
end
