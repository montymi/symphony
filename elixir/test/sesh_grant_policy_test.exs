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

  test "the controller's scope read needs its own grant, takes a requirement's words and returns the files" do
    sha = String.duplicate("a", 40)
    words = Enum.map_join(1..60, "-", &"word#{&1}")
    assert byte_size(words) > 120 and byte_size(words) <= 440
    body = %{"verb" => "scope", "name" => words, "repo" => "sesh", "commit" => sha}
    token = fn -> {:ok, "private"} end

    post = fn url, opts ->
      assert url == "https://connect.montymi.com/rest/v1/capabilities/ariadne.scope/invoke"
      assert opts[:json] == %{sentence: "scope sesh:#{words}@#{sha}"}
      rows = [%{"repo" => "sesh", "file" => "sesh/tickets.py", "ring" => "named", "confidence" => 0.3}]
      result = %{"as_of" => %{"sesh" => sha}, "files" => rows, "limits" => ["names only"], "prediction" => true}
      {:ok, %{status: 200, body: %{"ok" => true, "capability" => "ariadne.scope", "result" => result}}}
    end

    # Not in the operator's policy: nothing is asked.
    assert :error = SymphonyElixir.Sesh.Bridge.Ariadne.read(body, context_token: fn -> send(self(), :unexpected) end, context_post: post)
    refute_received :unexpected

    use_policy(fn d -> update_in(d, ["service", "context_grants"], &(&1 ++ ["ariadne.scope@1"])) end)
    assert {:ok, %{"repo" => "sesh", "as_of" => ^sha, "clipped" => false, "data" => data}} = SymphonyElixir.Sesh.Bridge.Ariadne.read(body, context_token: token, context_post: post)
    assert Jason.decode!(data) == [%{"repo" => "sesh", "file" => "sesh/tickets.py", "ring" => "named", "confidence" => 0.3}]

    # Longer than a requirement may be, and a symbol read keeps its own shorter limit.
    assert :error = SymphonyElixir.Sesh.Bridge.Ariadne.read(%{body | "name" => String.duplicate("x", 441)}, context_token: fn -> send(self(), :unexpected) end)
    assert :error = SymphonyElixir.Sesh.Bridge.Ariadne.read(%{body | "verb" => "query"}, context_token: fn -> send(self(), :unexpected) end)
    refute_received :unexpected
  end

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
