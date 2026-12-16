defmodule SymphonyElixir.Sesh.GrantScopeTest do
  use ExUnit.Case, async: true
  alias SymphonyElixir.Sesh.ServiceAuth

  @sesh %{"app_id" => "sesh", "verbs" => ["sesh.tickets@1"]}
  @ariadne %{
    "app_id" => "ariadne",
    "verbs" => [
      "ariadne.connections@1",
      "ariadne.decisions@1",
      "ariadne.neighbors@1",
      "ariadne.query@1",
      "ariadne.repos@1"
    ]
  }

  defp payload(grants, audiences) do
    %{"service" => "symphony", "grants" => grants, "audiences" => audiences}
  end

  test "Ariadne grant is optional and exact" do
    assert {:ok, ["123"]} = ServiceAuth.validate_grants(payload([@sesh], ["123"]))
    assert {:ok, ["123", "456"]} = ServiceAuth.validate_grants(payload([@ariadne, @sesh], ["123", "456"]))
  end

  test "wildcards, extra apps and duplicate audiences are refused" do
    wide = Map.put(@ariadne, "verbs", ["ariadne.*"])
    assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(payload([@sesh, wide], ["123", "456"]))

    assert {:error, :unexpected_styx_grants} =
             ServiceAuth.validate_grants(payload([@ariadne], ["123"]))

    assert {:error, :invalid_styx_audience} =
             ServiceAuth.validate_grants(payload([@sesh, @ariadne], ["123", "123"]))
  end
end
