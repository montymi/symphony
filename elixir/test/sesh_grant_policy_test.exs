defmodule SymphonyElixir.Sesh.GrantPolicyTest do
  # Synchronous: it swaps the one policy the rest of the suite shares, and restores it.
  use ExUnit.Case, async: false
  alias SymphonyElixir.Sesh.{Policy, ServiceAuth}
  alias SymphonyElixir.TestSeshPolicy

  setup do
    on_exit(&TestSeshPolicy.install/0)
    :ok
  end

  defp use_policy(mutate) do
    {:ok, p} = TestSeshPolicy.document() |> mutate.() |> Jason.encode!() |> Policy.from_text()
    Policy.configure(p)
  end

  defp grant(app, verbs), do: %{"app_id" => app, "verbs" => verbs}
  defp tracker, do: grant("sesh", ["sesh.claim@1", "sesh.submit@1", "sesh.tickets@1"])
  defp context, do: grant("ariadne", ~w(ariadne.connections@1 ariadne.decisions@1 ariadne.neighbors@1 ariadne.query@1 ariadne.repos@1))
  defp body(grants, service \\ "symphony"), do: %{"service" => service, "grants" => grants, "audiences" => grants |> Enum.with_index(101) |> Enum.map(fn {_grant, i} -> Integer.to_string(i) end)}

  test "the policy's own grant sets are accepted, in any order, and nothing else" do
    assert {:ok, _} = ServiceAuth.validate_grants(body([tracker()]))
    assert {:ok, _} = ServiceAuth.validate_grants(body([context(), tracker()]))
    assert {:ok, _} = ServiceAuth.validate_grants(body([grant("sesh", ["sesh.tickets@1"])]))
    assert {:ok, _} = ServiceAuth.validate_grants(body([grant("sesh", ["sesh.tickets@1", "sesh.submit@1", "sesh.claim@1"])]))

    for bad <- [
          body([grant("sesh", ["sesh.claim@1"])]),
          body([grant("sesh", ["sesh.tickets@1", "sesh.admin@1"])]),
          body([grant("ariadne", ["ariadne.query@1"]), tracker()]),
          body([context()]),
          body([tracker(), tracker()]),
          body([tracker(), grant("other", ["other.x@1"])]),
          body([tracker()], "someone-else"),
          body([]),
          %{"service" => "symphony", "grants" => "x", "audiences" => []},
          :nope
        ] do
      assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(bad)
    end

    audiences = fn grants, projects -> %{"service" => "symphony", "grants" => grants, "audiences" => projects} end
    assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(audiences.([tracker()], ["1", "2"]))
    assert {:error, :invalid_styx_audience} = ServiceAuth.validate_grants(audiences.([tracker()], ["x"]))
    assert {:error, :invalid_styx_audience} = ServiceAuth.validate_grants(audiences.([tracker(), context()], ["1", "1"]))
  end

  test "a policy with no context grants refuses a context app, and no read-only grants refuses the subset" do
    use_policy(fn d -> update_in(d, ["service"], &Map.drop(&1, ["context_grants", "read_only_grants"])) end)
    assert {:ok, _} = ServiceAuth.validate_grants(body([tracker()]))
    assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(body([context(), tracker()]))
    assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(body([grant("sesh", ["sesh.tickets@1"])]))
  end

  test "nothing about the tracker app, the service name or the verbs is a constant: another policy, another set" do
    use_policy(fn d ->
      d
      |> put_in(["service", "id"], "conductor")
      |> put_in(["service", "grants"], ["board.take@2", "board.hand-in@2"])
      |> put_in(["service", "read_only_grants"], ["board.take@2"])
      |> put_in(["service", "context_grants"], ["graph.read@1"])
    end)

    ok = [grant("board", ["board.take@2", "board.hand-in@2"]), grant("graph", ["graph.read@1"])]
    assert {:ok, _} = ServiceAuth.validate_grants(body(ok, "conductor"))
    assert {:ok, _} = ServiceAuth.validate_grants(body([grant("board", ["board.take@2"])], "conductor"))
    assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(body(ok, "symphony"))
    assert {:error, :unexpected_styx_grants} = ServiceAuth.validate_grants(body([tracker()], "conductor"))
  end
end
