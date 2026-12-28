defmodule SymphonyElixir.Sesh.AdapterTest do
  use ExUnit.Case, async: true
  alias SymphonyElixir.Sesh.{Adapter, ServiceAuth}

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
    # which ticket is not this reader's decision, but what is not a ticket id never leaves it
    for bad <- ["0", "030", "abc", "-1", "30 ", "2147483648", "", 30, nil] do
      assert {:error, :invalid_sesh_ticket_id} = Adapter.fetch_issues_by_ids([bad]), inspect(bad)
    end

    assert {:error, :invalid_sesh_state} = Adapter.fetch_issues_by_states(["ready", "bogus"])
    assert {:ok, []} = Adapter.fetch_issues_by_ids([])
    assert {:ok, []} = Adapter.fetch_issues_by_states([])
  end

  test "only a full report read carries the owner's approval and planned read scope" do
    fields = %{
      "readied_by" => "owner-1",
      "approval_scope" => "sha256:" <> String.duplicate("b", 64),
      "plan_repo" => "montymi/sesh",
      "plan_files" => ["a.py"],
      "plan_new_files" => []
    }

    [item] = response()["result"]["items"]
    report = Map.merge(item, Map.put(fields, "description", "Symphony-Report/1 request"))
    full = put_in(response(), ["result", "items"], [report])
    assert {:ok, issue} = Adapter.normalize(full)
    assert Map.take(issue.native_ref, Map.keys(fields)) == fields

    assert {:ok, [summary]} = Adapter.normalize_list(full)
    assert Map.take(summary.native_ref, Map.keys(fields)) == %{}

    write = put_in(response(), ["result", "items"], [Map.merge(item, fields)])
    assert {:ok, issue} = Adapter.normalize(write)
    assert Map.take(issue.native_ref, Map.keys(fields)) == %{}
  end

  test "declares service token as a secret" do
    assert Adapter.secret_environment_names(%{}) == ["STYX_SERVICE_ACCESS_TOKEN", "STYX_SERVICE_PRIVATE_KEY"]
  end

  test "JWT assertion binds the machine identity, key id, issuer and five-minute lifetime" do
    key = :public_key.generate_key({:rsa, 2048, 65_537})
    jwt = ServiceAuth.assertion("123", "456", key, 1000, "https://styx.montymi.com")
    [h, p, sig] = String.split(jwt, ".")
    assert Jason.decode!(Base.url_decode64!(h, padding: false)) == %{"alg" => "RS256", "typ" => "JWT", "kid" => "456"}
    assert Jason.decode!(Base.url_decode64!(p, padding: false)) == %{"iss" => "123", "sub" => "123", "aud" => "https://styx.montymi.com", "iat" => 1000, "exp" => 1300}
    assert :public_key.verify(h <> "." <> p, :sha256, Base.url_decode64!(sig, padding: false), {:RSAPublicKey, elem(key, 2), elem(key, 3)})
  end
end

defmodule SymphonyElixir.Sesh.AdapterListTest do
  use ExUnit.Case, async: true
  alias SymphonyElixir.Sesh.Adapter

  @hash "sha256:" <> String.duplicate("b", 64)

  defp item(attrs \\ %{}) do
    Map.merge(
      %{"id" => 61, "title" => "Broker", "status" => "ready", "priority" => "high", "session" => "Styx", "ready_revision" => 2, "text_hash" => @hash},
      attrs
    )
  end

  defp list(items), do: %{"ok" => true, "capability" => "sesh.tickets", "result" => %{"items" => items}}

  test "a list read gives a wake-up summary: id, session, state, revision and hash, no text" do
    assert {:ok, [issue, other]} = Adapter.normalize_list(list([item(), item(%{"id" => 62, "session" => "Sesh", "ready_revision" => 0})]))
    assert issue.id == "61" and issue.identifier == "SESH-61" and issue.state == "ready"
    assert issue.native_ref == %{"ready_revision" => 2, "text_hash" => @hash, "session" => "Styx"}
    assert issue.description == nil and issue.dispatchable == false
    assert other.native_ref["session"] == "Sesh"
    assert {:ok, []} = Adapter.normalize_list(list([]))
  end

  test "a malformed item or response refuses the whole list" do
    for bad <- [%{"id" => 0}, %{"title" => ""}, %{"status" => "bogus"}, %{"session" => ""}, %{"ready_revision" => -1}, %{"text_hash" => "x"}] do
      assert {:error, :invalid_sesh_ticket} = Adapter.normalize_list(list([item(), item(bad)])), inspect(bad)
    end

    assert {:error, :invalid_sesh_ticket} = Adapter.normalize_list(list([%{}]))
    assert {:error, :invalid_sesh_response} = Adapter.normalize_list(%{"ok" => true, "capability" => "sesh.notes", "result" => %{"items" => []}})
    assert {:error, :invalid_sesh_response} = Adapter.normalize_list(%{"ok" => false})
  end

  test "the full read carries the session too, and refuses a summary without text" do
    full = list([Map.merge(item(), %{"description" => "Text", "comments" => []})])
    assert {:ok, issue} = Adapter.normalize(full)
    assert issue.description == "Text" and issue.native_ref["session"] == "Styx"
    assert {:error, :invalid_sesh_ticket} = Adapter.normalize(list([item()]))
  end
end
