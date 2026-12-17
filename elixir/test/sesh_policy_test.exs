defmodule SymphonyElixir.Sesh.PolicyTest do
  # Synchronous: it resets and restores the one policy the rest of the suite shares.
  use ExUnit.Case, async: false
  alias SymphonyElixir.Sesh.{Adapter, Bridge, Execution, Policy, ServiceAuth}
  alias SymphonyElixir.TestSeshPolicy

  setup do
    on_exit(&TestSeshPolicy.install/0)
    :ok
  end

  defp doc(mutate), do: TestSeshPolicy.document() |> mutate.() |> Jason.encode!()

  test "parses the service identity, connect origin and the three grant sets" do
    assert {:ok, p} = Policy.from_text(TestSeshPolicy.text())
    assert p.service_id == "symphony" and p.service_issuer == "charon" and p.styx_subject == "404153149151043513"
    assert p.app == "sesh" and p.grants == ["sesh.claim@1", "sesh.submit@1", "sesh.tickets@1"]
    assert p.read_only_grants == ["sesh.tickets@1"] and length(p.context_grants) == 5
    assert p.connect_origin == "https://connect.montymi.com" and p.issuer == "https://styx.montymi.com"
  end

  test "the digest is the sha256 of the raw text, the one Node reports for the same bytes" do
    text = TestSeshPolicy.text()
    assert {:ok, %{digest: digest}} = Policy.from_text(text)
    assert digest == Base.encode16(:crypto.hash(:sha256, text), case: :lower)
    assert {:ok, %{digest: other}} = Policy.from_text(text <> "\n")
    assert other != digest
  end

  test "both optional grant lists may be absent" do
    text = doc(fn d -> update_in(d, ["service"], &Map.drop(&1, ["read_only_grants", "context_grants"])) end)
    assert {:ok, p} = Policy.from_text(text)
    assert p.read_only_grants == [] and p.context_grants == []
  end

  test "a malformed policy is refused, never partly read" do
    bad = [
      fn d -> Map.put(d, "version", 2) end,
      fn d -> Map.delete(d, "connect") end,
      fn d -> Map.delete(d, "service") end,
      fn d -> put_in(d, ["connect", "origin"], "http://insecure.example") end,
      fn d -> put_in(d, ["connect", "issuer"], "https://x.example/path") end,
      fn d -> put_in(d, ["connect"], %{"origin" => "https://x.example"}) end,
      fn d -> put_in(d, ["service", "id"], "Bad Id") end,
      fn d -> put_in(d, ["service", "issuer"], 5) end,
      fn d -> put_in(d, ["service", "styx_subject"], "abc") end,
      fn d -> Map.update!(d, "service", &Map.delete(&1, "id")) end,
      fn d -> Map.update!(d, "service", &Map.delete(&1, "grants")) end,
      fn d -> put_in(d, ["service", "grants"], []) end,
      fn d -> put_in(d, ["service", "grants"], "sesh.claim@1") end,
      fn d -> put_in(d, ["service", "grants"], ["sesh.claim@1", "sesh.claim@1"]) end,
      fn d -> put_in(d, ["service", "grants"], ["sesh.claim@1", "other.submit@1"]) end,
      fn d -> put_in(d, ["service", "grants"], ["nodot@1"]) end,
      fn d -> put_in(d, ["service", "grants"], ["Sesh.claim@1"]) end,
      fn d -> put_in(d, ["service", "grants"], Enum.map(1..17, &"sesh.v#{&1}@1")) end,
      fn d -> put_in(d, ["service", "read_only_grants"], ["sesh.admin@1"]) end,
      fn d -> put_in(d, ["service", "context_grants"], ["sesh.query@1"]) end,
      fn d -> put_in(d, ["service", "context_grants"], ["a.x@1", "b.y@1"]) end
    ]

    for mutate <- bad, do: assert({:error, :invalid_policy} = Policy.from_text(doc(mutate)))

    for text <- ["", "not json", "[]", "5", "null", String.duplicate("x", 1_048_577)] do
      assert {:error, :invalid_policy} = Policy.from_text(text)
    end

    assert {:error, :invalid_policy} = Policy.from_text(nil)
  end

  test "the default environment is the process environment: with no policy variable set it is unset" do
    # The suite runs without SYMPHONY_POLICY(_FILE); the no-argument forms read the real environment.
    assert :unset = Policy.load()
    Policy.reset()
    assert :unset = Policy.boot()
    assert {:error, :policy_not_configured} = Policy.fetch()
  end

  test "load: absent is unset; inline or an absolute file; both, a relative path or a missing file are refused" do
    assert :unset = Policy.load(%{})
    assert {:ok, %{service_id: "symphony"}} = Policy.load(%{"SYMPHONY_POLICY" => TestSeshPolicy.text()})

    dir = Path.join(System.tmp_dir!(), "pol-" <> Integer.to_string(System.unique_integer([:positive])))
    File.mkdir_p!(dir)
    file = Path.join(dir, "p.json")
    File.write!(file, TestSeshPolicy.text())

    try do
      assert {:ok, %{service_id: "symphony"}} = Policy.load(%{"SYMPHONY_POLICY_FILE" => file})
      assert {:error, :invalid_policy} = Policy.load(%{"SYMPHONY_POLICY_FILE" => file, "SYMPHONY_POLICY" => TestSeshPolicy.text()})
      assert {:error, :invalid_policy} = Policy.load(%{"SYMPHONY_POLICY_FILE" => "relative/p.json"})
      assert {:error, :invalid_policy} = Policy.load(%{"SYMPHONY_POLICY_FILE" => Path.join(dir, "missing.json")})
      assert {:error, :invalid_policy} = Policy.load(%{"SYMPHONY_POLICY_FILE" => dir})
    after
      File.rm_rf!(dir)
    end
  end

  test "configure, fetch and reset: with none configured everything that asks is refused" do
    Policy.reset()
    assert {:error, :policy_not_configured} = Policy.fetch()
    assert {:ok, p} = Policy.boot(%{"SYMPHONY_POLICY" => TestSeshPolicy.text()})
    assert {:ok, ^p} = Policy.fetch()
    Policy.reset()
    assert :unset = Policy.boot(%{})
    assert {:error, :policy_not_configured} = Policy.fetch()
    assert {:error, :invalid_policy} = Policy.boot(%{"SYMPHONY_POLICY" => "{}"})
    assert {:error, :policy_not_configured} = Policy.fetch()
  end

  test "an unconfigured policy refuses claim, submit and token before any network call" do
    Policy.reset()
    auth = fn -> flunk("no auth without a policy") end
    post = fn _, _ -> flunk("no request without a policy") end
    assert {:error, :policy_not_configured} = Execution.claim(30, 1, "sha256:" <> String.duplicate("a", 64), auth: auth, post: post)
    assert {:error, :policy_not_configured} = ServiceAuth.token()
    assert {:error, :policy_not_configured} = Adapter.fetch_issues_by_ids(["30"])
    assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(%{"service" => "symphony", "grants" => [], "audiences" => []})
  end

  test "the private plug answers a provable refusal, not an uncertain write, when no policy is configured" do
    Policy.reset()
    secret = String.duplicate("ab", 32)
    body = %{"id" => 30, "ready_revision" => 1, "text_hash" => "sha256:" <> String.duplicate("a", 64), "nonce" => String.duplicate("1", 32)}

    conn =
      Plug.Test.conn(:post, "/internal/v1/sesh/claim", Jason.encode!(body))
      |> Plug.Conn.put_req_header("authorization", "Bearer " <> secret)
      |> Plug.Conn.put_req_header("content-type", "application/json")
      |> Bridge.Plug.call(Bridge.Plug.init(secret: secret))

    assert conn.status == 409
    assert Jason.decode!(conn.resp_body) == %{"error" => "policy_not_configured", "outcome" => "refused"}
  end
end
