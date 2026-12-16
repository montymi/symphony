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
            "description" => "",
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
    assert String.contains?(issue.description, "Requirements")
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
    assert Adapter.secret_environment_names(%{}) == ["STYX_SERVICE_ACCESS_TOKEN"]
  end
end
