defmodule SymphonyElixir.Sesh.AriadneTest do
  use ExUnit.Case, async: false

  alias SymphonyElixir.Sesh.Bridge.Ariadne
  alias SymphonyElixir.Sesh.Policy
  alias SymphonyElixir.TestSeshPolicy

  @sha String.duplicate("a", 40)
  @snapshot :crypto.hash(:sha256, "sesh@" <> @sha) |> Base.encode16(case: :lower) |> binary_part(0, 12)
  @verbs ~w(coverage crypto impact outline overlap radar scope xray)
  @grants Enum.map(@verbs, &("ariadne." <> &1 <> "@1"))

  setup do
    on_exit(&TestSeshPolicy.install/0)
    :ok
  end

  defp policy(grants) do
    TestSeshPolicy.document()
    |> update_in(["service", "context_grants"], &(&1 ++ @grants))
    |> put_in(["service", "worker_context_grants"], grants)
    |> Jason.encode!()
    |> Policy.from_text()
  end

  defp enable do
    assert {:ok, p} = policy(@grants)
    Policy.configure(p)
  end

  defp ask(verb, name), do: %{"worker" => true, "verb" => verb, "repo" => "sesh", "name" => name, "commit" => @sha}

  defp answer(body, response) do
    verb = body["verb"]

    post = fn url, opts ->
      send(self(), {:asked, url, opts[:json].sentence})
      {:ok, %{status: 200, body: %{"ok" => true, "capability" => "ariadne." <> verb, "result" => response}}}
    end

    Ariadne.read(body, context_token: fn -> {:ok, "private"} end, context_post: post)
  end

  test "only an explicit subset of the service context grants can reach workers" do
    for bad <- [[], nil, ["ariadne.query@1"], ["ariadne.source@1"], ["ariadne.brief@1"], ["ariadne.scope@1", "ariadne.scope@1"]] do
      assert policy(bad) == {:error, :invalid_policy}
    end

    doc = put_in(TestSeshPolicy.document(), ["service", "worker_context_grants"], ["ariadne.impact@1"])
    assert Policy.from_text(Jason.encode!(doc)) == {:error, :invalid_policy}
    assert {:ok, p} = policy(["ariadne.impact@1"])
    Policy.configure(p)
    assert :error = answer(ask("scope", "requirement"), %{})
    refute_received {:asked, _, _}
    # Controller-only prediction never uses the worker projection.
    assert {:ok, %{"data" => "[]"}} = answer(Map.delete(ask("scope", "requirement"), "worker"), %{"as_of" => %{"sesh" => @sha}, "files" => []})
    assert_received {:asked, _, "scope sesh:requirement@" <> @sha}
  end

  test "worker calls bind one repository at one commit and strip unrelated fields" do
    enable()

    for {verb, name, field} <- [
          {"coverage", "", "repos"},
          {"crypto", "", "algorithms"},
          {"impact", "Ticket.save", "affected"},
          {"outline", "lib/api", "files"},
          {"outline", "", "files"},
          {"overlap", "first~second", "shared"},
          {"radar", "", "findings"},
          {"scope", "save-ticket", "files"},
          {"xray", "", "routes"}
        ] do
      result = %{"as_of" => %{"sesh" => @sha}, "snapshot" => @snapshot, field => [%{"repo" => "sesh"}], "extra" => "ignored"}
      assert {:ok, %{"data" => data, "as_of" => @sha, "repo" => "sesh"}} = answer(ask(verb, name), result)
      assert Jason.decode!(data) == %{field => [%{"repo" => "sesh"}]}
      target = if name == "", do: "sesh", else: "sesh:" <> name
      sentence = "#{verb} #{target}@#{@sha}!"
      url = "https://connect.montymi.com/rest/v1/capabilities/ariadne.#{verb}/invoke"
      assert_received {:asked, ^url, ^sentence}
    end
  end

  test "refuse mixed snapshots, wrong pins and foreign nested evidence" do
    enable()
    base = %{"as_of" => %{"sesh" => @sha}, "snapshot" => @snapshot, "affected" => []}

    for change <- [
          %{"as_of" => %{"sesh" => @sha, "kits" => @sha}},
          %{"as_of" => %{"sesh" => String.duplicate("b", 40)}},
          %{"snapshot" => "other"},
          %{"affected" => nil},
          %{"affected" => [%{"path" => [%{"repo" => "other"}]}]},
          %{"affected" => [%{"by_repo" => %{"other" => 1}}]}
        ] do
      assert :error = answer(ask("impact", "Ticket"), Map.merge(base, change))
    end
  end

  test "injected selectors and malformed operands never reach Charon" do
    enable()

    assert :error = Ariadne.read(%{}, [])

    for body <- [
          ask("scope", ""),
          ask("coverage", "other"),
          ask("crypto", "system"),
          ask("overlap", "a~a"),
          ask("overlap", "a~b~c~d~e"),
          ask("overlap", "first~other:second"),
          ask("impact", "../.git"),
          ask("impact", "x@latest"),
          ask("outline", "file.key"),
          ask("review", ""),
          ask("impact", "x!"),
          ask("scope", String.duplicate("x", 401)),
          Map.put(ask("impact", "x"), "sentence", "query x"),
          Map.delete(ask("impact", "x"), "worker"),
          Map.put(ask("outline", "x"), "worker", false)
        ] do
      assert :error = answer(body, %{})
    end

    refute_received {:asked, _, _}
  end
end
