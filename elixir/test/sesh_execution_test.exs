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
    assert {:ok, claim} = Execution.claim(30, 1, @hash, opts)
    nonce = claim["nonce"]
    assert Regex.match?(~r/^[0-9a-f]{32}$/, nonce)
    assert_receive {:request, "https://connect.montymi.com/rest/v1/capabilities/sesh.claim/invoke", sentence}
    assert sentence == "claim ticket #30 revision 1 hash #{@hash} nonce #{nonce}"
    assert {:ok, %{"nonce" => ^nonce, "claim_id" => 4}} = Execution.claim(30, 1, @hash, Keyword.put(opts, :nonce, nonce))
    assert_receive {:request, "https://connect.montymi.com/rest/v1/capabilities/sesh.claim/invoke", ^sentence}
    assert {:ok, true} = Execution.submit(claim, @pr, opts)
    assert_receive {:request, "https://connect.montymi.com/rest/v1/capabilities/sesh.submit/invoke", sentence}
    assert sentence == "submit ticket #30 revision 1 hash #{@hash} nonce #{nonce} pr #{@pr}"
    assert {:error, :submission_unconfirmed} = Execution.submit(Map.put(claim, "claim_id", 5), @pr, opts)
  end

  test "invalid claim cannot make a network request" do
    auth = fn -> flunk("unexpected auth") end
    assert {:error, :invalid_claim_binding} = Execution.claim(30, 0, @hash, auth: auth)
    assert {:error, :invalid_claim_binding} = Execution.claim(30, 1, "wrong", auth: auth)
  end

  test "claim receipt must match exact revision and hash, with sufficient lease" do
    nonce = String.duplicate("b", 32)
    expired = DateTime.utc_now() |> DateTime.add(-60, :second) |> DateTime.to_iso8601()
    receipt = %{"id" => 30, "claim_id" => 1, "ready_revision" => 1, "text_hash" => @hash, "expires_at" => expired}
    assert {:error, :invalid_claim_receipt} = Execution.claim_receipt(receipt, 30, 1, @hash, nonce)
    assert {:error, :invalid_claim_receipt} = Execution.claim_receipt(receipt, 30, 2, @hash, nonce)
  end

  test "any ticket: the sentence, the receipt and the confirmation all carry that ticket's id" do
    parent = self()
    auth = fn -> {:ok, "token"} end

    post = fn url, opts ->
      send(parent, {:request, url, opts[:json].sentence})

      if String.ends_with?(url, "sesh.claim/invoke") do
        expires = DateTime.utc_now() |> DateTime.add(120, :second) |> DateTime.to_iso8601()
        result = %{"id" => 61, "claim_id" => 9, "ready_revision" => 2, "text_hash" => @hash, "expires_at" => expires}
        {:ok, %{status: 200, body: %{"ok" => true, "capability" => "sesh.claim", "result" => result}}}
      else
        {:ok,
         %{status: 200, body: %{"ok" => true, "capability" => "sesh.submit", "result" => %{"id" => 61, "claim_id" => 9, "ready_revision" => 2, "pr" => "https://github.com/montymi/rusty/pull/7"}}}}
      end
    end

    opts = [auth: auth, post: post]
    assert {:ok, %{"id" => 61, "service" => "symphony"} = claim} = Execution.claim(61, 2, @hash, opts)
    assert_receive {:request, _, "claim ticket #61 revision 2 hash " <> _}
    # a claim answered for a different ticket is not this claim
    assert {:error, :invalid_claim_receipt} = Execution.claim(62, 2, @hash, opts)
    # any repository's pull request address is a pull request address; the policy decides which repos run
    assert {:ok, true} = Execution.submit(claim, "https://github.com/montymi/rusty/pull/7", opts)
    assert_receive {:request, _, "submit ticket #61 revision 2 hash " <> _}
    # not a pull request: another host, an issue, a trailing path, a leading zero, an overlong number
    for pr <- [
          "https://evil.example/montymi/rusty/pull/7",
          "https://github.com/montymi/rusty/issues/7",
          "https://github.com/montymi/rusty/pull/7/files",
          "https://github.com/montymi/rusty/pull/07",
          "https://github.com/montymi/rusty/pull/12345678901",
          "http://github.com/montymi/rusty/pull/7",
          7
        ] do
      assert {:error, :submission_unconfirmed} = Execution.submit(claim, pr, auth: fn -> flunk("no auth") end, post: fn _, _ -> flunk("no request") end), inspect(pr)
    end
  end

  test "a receipt that does not name this service is refused before any request" do
    receipt = %{"service" => "someone-else", "id" => 30, "claim_id" => 1, "ready_revision" => 1, "text_hash" => @hash, "nonce" => String.duplicate("a", 32)}
    assert {:error, :submission_unconfirmed} = Execution.submit(receipt, @pr, auth: fn -> flunk("no auth") end, post: fn _, _ -> flunk("no request") end)

    for ticket <- [0, -1, "30", nil, 2_147_483_648] do
      assert {:error, :invalid_claim_binding} = Execution.claim(ticket, 1, @hash, auth: fn -> flunk("no auth") end)
    end
  end
end
