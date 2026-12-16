defmodule SymphonyElixir.Sesh.GrantValidationTest do
  use ExUnit.Case, async: true
  alias SymphonyElixir.Sesh.ServiceAuth

  defp response(verbs), do: %{"service" => "symphony", "grants" => [%{"app_id" => "sesh", "verbs" => verbs}], "audiences" => ["123"]}

  test "accepts bootstrap and exact combined grant in any order" do
    assert {:ok, ["123"]} = ServiceAuth.validate_grants(response(["sesh.tickets@1"]))
    assert {:ok, ["123"]} = ServiceAuth.validate_grants(response(["sesh.tickets@1", "sesh.submit@1", "sesh.claim@1"]))
  end

  test "rejects extra, duplicate, missing and wildcard capabilities" do
    for verbs <- [["*"], ["READS"], ["sesh.claim@1"], ["sesh.tickets@1", "sesh.tickets@1"], ["sesh.tickets@1", "sesh.claim@1", "sesh.submit@1", "sesh.close@1"]] do
      assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(response(verbs))
    end
  end

  test "rejects wrong identity, extra app grants and invalid audiences" do
    body = response(["sesh.tickets@1"])
    assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(Map.put(body, "service", "other"))
    assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(Map.update!(body, "grants", &(&1 ++ &1)))
    assert {:error, :invalid_styx_audience} = ServiceAuth.validate_grants(Map.put(body, "audiences", ["invalid"]))
    assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(Map.put(body, "audiences", ["123", "456"]))
  end
end
