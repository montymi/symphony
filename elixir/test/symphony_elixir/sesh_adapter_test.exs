defmodule SymphonyElixir.Sesh.AdapterTest do
  use ExUnit.Case, async: true
  alias SymphonyElixir.Sesh.Adapter

  defp response do
    %{
      "ok" => true,
      "capability" => "sesh.tickets",
      "result" => %{
        "items" => [
          %{
            "id" => 30,
            "session" => "Sesh",
            "title" => "Edit tickets",
            "description" => "Approved requirements",
            "status" => "ready",
            "ready_revision" => 1,
            "text_hash" => "sha256:" <> String.duplicate("a", 64),
            "comments" => [%{"text" => "Requirements"}]
          }
        ]
      }
    }
  end

  test "normalizes approved work but never dispatches in bootstrap" do
    assert {:ok, issue} = Adapter.normalize(response())
    assert issue.identifier == "SESH-30"
    assert issue.state == "ready"
    assert issue.native_ref["ready_revision"] == 1
    assert issue.description == "Approved requirements"
    refute String.contains?(issue.description, "Requirements")
    refute issue.dispatchable
  end

  test "refuses malformed and out-of-scope responses" do
    assert {:error, :invalid_sesh_response} = Adapter.normalize(%{})
    bad = put_in(response(), ["result", "items"], [%{"id" => 31}])
    assert {:error, :invalid_sesh_ticket} = Adapter.normalize(bad)
    assert {:error, :outside_sesh_bootstrap_scope} = Adapter.fetch_issues_by_ids(["31"])
    assert {:ok, []} = Adapter.fetch_issues_by_ids([])
    assert {:ok, []} = Adapter.fetch_issues_by_states([])
  end

  test "declares service token as a secret" do
    assert Adapter.secret_environment_names(%{}) == ["STYX_SERVICE_ACCESS_TOKEN", "STYX_SERVICE_PRIVATE_KEY"]
  end

  test "JWT assertion binds the machine identity, key id, issuer and five-minute lifetime" do
    key = :public_key.generate_key({:rsa, 2048, 65537})
    jwt = SymphonyElixir.Sesh.ServiceAuth.assertion("123", "456", key, 1000)
    [h, p, sig] = String.split(jwt, ".")
    assert Jason.decode!(Base.url_decode64!(h, padding: false)) == %{"alg" => "RS256", "typ" => "JWT", "kid" => "456"}
    assert Jason.decode!(Base.url_decode64!(p, padding: false)) == %{"iss" => "123", "sub" => "123", "aud" => "https://styx.montymi.com", "iat" => 1000, "exp" => 1300}
    assert :public_key.verify(h <> "." <> p, :sha256, Base.url_decode64!(sig, padding: false), {:RSAPublicKey, elem(key, 2), elem(key, 3)})
  end
end
