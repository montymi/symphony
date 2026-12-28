defmodule SymphonyElixir.Sesh.BridgeTest do
  use ExUnit.Case, async: true
  import Plug.Conn
  import Plug.Test
  alias SymphonyElixir.Sesh.Bridge
  alias SymphonyElixir.Sesh.Bridge.{Plug, Poller}
  alias SymphonyElixir.Tracker.Issue

  @secret String.duplicate("ab", 32)
  @hash "sha256:" <> String.duplicate("c", 64)
  @receipt %{
    "service" => "symphony",
    "id" => 30,
    "claim_id" => 4,
    "ready_revision" => 1,
    "text_hash" => @hash,
    "nonce" => String.duplicate("1", 32),
    "expires_at" => "2030-01-01T00:00:00Z"
  }

  defp issue(attrs \\ %{}) do
    struct(
      Issue,
      Map.merge(
        %{
          id: "30",
          identifier: "SESH-30",
          title: "T",
          description: "D",
          state: "ready",
          native_ref: %{"ready_revision" => 1, "text_hash" => @hash, "session" => "Sesh"},
          dispatchable: false
        },
        attrs
      )
    )
  end

  defp env(extra \\ %{}), do: Map.merge(%{"SYMPHONY_SESH_DISPATCH" => "enabled", "SYMPHONY_BRIDGE_SECRET" => @secret}, extra)

  describe "flag and configuration" do
    test "disabled unless exactly enabled" do
      for value <- [nil, "", "1", "true", "ENABLED", "disabled"] do
        e = if value, do: %{"SYMPHONY_SESH_DISPATCH" => value, "SYMPHONY_BRIDGE_SECRET" => @secret}, else: %{"SYMPHONY_BRIDGE_SECRET" => @secret}
        refute Bridge.enabled?(e)
        assert Bridge.start_specs(e) == :disabled
      end

      assert Bridge.enabled?(env())
    end

    test "enabled builds loopback-only listener and poller specs" do
      assert {:ok, [{Bandit, bandit}, {Poller, poller}]} = Bridge.start_specs(env())
      assert bandit[:ip] == {127, 0, 0, 1}
      assert bandit[:port] == 8083
      assert bandit[:plug] == {Plug, [secret: @secret]}
      assert poller[:url] == "http://127.0.0.1:8082"
      assert poller[:secret] == @secret

      assert {:ok, [{Bandit, bandit}, {Poller, poller}]} =
               Bridge.start_specs(env(%{"SYMPHONY_BRIDGE_CONTROLLER_PORT" => "39001", "SYMPHONY_BRIDGE_ELIXIR_PORT" => "39002"}),
                 fetch_ticket: :t,
                 fetch: :f,
                 claim: :c,
                 submit: :s,
                 release: :r,
                 report: :p,
                 notify: :n,
                 interval: 5,
                 ignored: 1
               )

      assert bandit[:port] == 39_002
      calls = [fetch_ticket: :t, claim: :c, submit: :s, release: :r, report: :p]
      assert bandit[:plug] == {Plug, [secret: @secret] ++ calls}
      assert poller[:url] == "http://127.0.0.1:39001"
      assert Keyword.take(poller, [:fetch, :notify, :interval]) == [fetch: :f, notify: :n, interval: 5]
    end

    test "invalid secret, ports or collisions refuse" do
      bad = [
        %{"SYMPHONY_BRIDGE_SECRET" => "short"},
        %{"SYMPHONY_BRIDGE_SECRET" => String.upcase(@secret)},
        %{"SYMPHONY_BRIDGE_CONTROLLER_PORT" => "80"},
        %{"SYMPHONY_BRIDGE_CONTROLLER_PORT" => "x"},
        %{"SYMPHONY_BRIDGE_CONTROLLER_PORT" => "70000"},
        %{"SYMPHONY_BRIDGE_ELIXIR_PORT" => "8082x"},
        %{"SYMPHONY_BRIDGE_ELIXIR_PORT" => "8082"},
        %{"SYMPHONY_BRIDGE_ELIXIR_PORT" => "8081"},
        %{"SYMPHONY_BRIDGE_CONTROLLER_PORT" => "8080"},
        %{"PORT" => "8083"}
      ]

      for extra <- bad, do: assert(Bridge.start_specs(env(extra)) == {:error, :invalid_bridge_config})
      assert Bridge.start_specs(%{"SYMPHONY_SESH_DISPATCH" => "enabled"}) == {:error, :invalid_bridge_config}
      refute Bridge.secret?(nil)
    end
  end

  describe "payload and notify" do
    test "payload carries only id, revision and hash, and only for ready tickets" do
      assert Bridge.payload(issue()) == {:ok, %{"id" => 30, "ready_revision" => 1, "text_hash" => @hash}}
      # Any ticket: the controller re-reads its approval; this payload grants nothing.
      assert Bridge.payload(issue(%{id: "61"})) == {:ok, %{"id" => 61, "ready_revision" => 1, "text_hash" => @hash}}

      for bad <- [
            issue(%{state: "doing"}),
            issue(%{id: "0"}),
            issue(%{id: "030"}),
            issue(%{id: "abc"}),
            issue(%{id: "30x"}),
            issue(%{id: "2147483648"}),
            issue(%{id: nil}),
            issue(%{native_ref: nil}),
            issue(%{native_ref: %{"ready_revision" => 0, "text_hash" => @hash}}),
            issue(%{native_ref: %{"ready_revision" => 2_147_483_648, "text_hash" => @hash}}),
            issue(%{native_ref: %{"ready_revision" => 1, "text_hash" => "sha256:zz"}}),
            issue(%{native_ref: %{"ready_revision" => 1, "text_hash" => 5}}),
            :nope
          ] do
        assert Bridge.payload(bad) == {:error, :not_ready_ticket}
      end
    end

    test "notify posts the minimal payload with the bearer and maps replies" do
      parent = self()

      post = fn url, opts ->
        send(parent, {:post, url, opts})
        {:ok, %{status: 202, body: %{"status" => "accepted"}}}
      end

      assert Bridge.notify(issue(%{description: "secret text"}), url: "http://127.0.0.1:8082", secret: @secret, post: post) == {:ok, "accepted"}
      assert_receive {:post, "http://127.0.0.1:8082/internal/v1/sesh-dispatch", opts}
      assert opts[:json] == %{"id" => 30, "ready_revision" => 1, "text_hash" => @hash}
      assert opts[:headers] == [{"authorization", "Bearer " <> @secret}]
      assert opts[:redirect] == false and opts[:retry] == false
      refute inspect(opts) =~ "secret text"
    end

    test "notify fails closed" do
      opts = fn post -> [url: "http://127.0.0.1:8082", secret: @secret, post: post] end
      assert Bridge.notify(issue(%{state: "open"}), opts.(fn _, _ -> flunk("must not post") end)) == {:error, :not_ready_ticket}
      assert Bridge.notify(issue(), opts.(fn _, _ -> {:ok, %{status: 403, body: %{}}} end)) == {:error, {:controller_http, 403}}
      assert Bridge.notify(issue(), opts.(fn _, _ -> {:ok, %{status: 200, body: %{"status" => "launch"}}} end)) == {:error, {:controller_http, 200}}
      assert Bridge.notify(issue(), opts.(fn _, _ -> {:error, :econnrefused} end)) == {:error, :controller_unreachable}
      assert Bridge.notify(issue(), opts.(fn _, _ -> raise "boom" end)) == {:error, :controller_unreachable}
      assert Bridge.notify(issue(), opts.(fn _, _ -> {:ok, %{status: 200, body: %{"status" => "busy"}}} end)) == {:ok, "busy"}
    end
  end

  describe "poller" do
    test "wakes the controller only for ready Sesh tickets" do
      parent = self()
      fetch = fn ["ready"] -> {:ok, [issue(), issue(%{state: "ready", native_ref: nil})]} end

      notify = fn i, opts ->
        send(parent, {:notify, i.id, Enum.sort(Keyword.keys(opts))})
        {:ok, "accepted"}
      end

      assert Poller.poll_once(fetch: fetch, notify: notify, url: "u", secret: "s", post: :p, other: 1) == [{:ok, "accepted"}]
      assert_receive {:notify, "30", [:post, :secret, :url]}
      refute_receive {:notify, _, _}
      failing = fn _ -> {:error, :sesh_transport} end
      assert Poller.poll_once(fetch: failing, notify: notify) == [{:error, {:fetch, :sesh_transport}}]
      assert Poller.poll_once(fetch: fn _ -> {:ok, []} end, notify: notify) == []
    end

    test "default fetch and notify go through the Sesh adapter and bridge, failing closed without credentials" do
      assert [{:error, {:fetch, :missing_styx_identity_config}}] = Poller.poll_once([])
    end

    test "server polls, logs a summary and reschedules" do
      parent = self()

      fetch = fn _ ->
        send(parent, :fetched)
        {:ok, [issue()]}
      end

      outcomes = :counters.new(1, [])

      notify = fn _, _ ->
        n = :counters.get(outcomes, 1)
        :counters.add(outcomes, 1, 1)
        Enum.at([{:ok, "busy"}, {:error, :controller_unreachable}, {:error, {:controller_http, 403}}], rem(n, 3))
      end

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          {:ok, pid} = Poller.start_link(name: nil_name(), fetch: fetch, notify: notify, interval: 10)
          assert_receive :fetched
          assert_receive :fetched
          assert_receive :fetched
          GenServer.stop(pid)
        end)

      assert log =~ "sesh bridge poll: busy"
      assert log =~ "controller_unreachable"
      assert log =~ "controller_http"
    end

    test "empty poll is summarised" do
      log =
        ExUnit.CaptureLog.capture_log(fn ->
          {:ok, pid} = Poller.start_link(name: nil_name(), fetch: fn _ -> {:ok, []} end, interval: 1_000)
          Process.sleep(50)
          GenServer.stop(pid)
        end)

      assert log =~ "no ready tickets"
    end

    defp nil_name, do: :"poller_#{System.unique_integer([:positive])}"
  end

  describe "private plug" do
    defp opts(extra \\ []), do: Plug.init(Keyword.merge([secret: @secret], extra))

    defp call(path, body, extra \\ [], headers \\ [{"authorization", "Bearer " <> @secret}, {"content-type", "application/json"}], method \\ :post) do
      conn = conn(method, path, if(is_binary(body), do: body, else: Jason.encode!(body)))
      conn = Enum.reduce(headers, conn, fn {k, v}, c -> put_req_header(c, k, v) end)
      Plug.call(conn, opts(extra))
    end

    defp json(conn), do: Jason.decode!(conn.resp_body)

    test "the private graph route builds only granted, pinned reads and strips unrelated fields" do
      sha = String.duplicate("a", 40)

      for {verb, key} <- [{"query", "matches"}, {"neighbors", "edges"}, {"connections", "connections"}, {"decisions", "decisions"}] do
        body = %{"verb" => verb, "name" => "Ticket.save", "repo" => "sesh", "commit" => sha}

        post = fn url, opts ->
          assert url == "https://connect.montymi.com/rest/v1/capabilities/ariadne.#{verb}/invoke"
          assert opts[:json] == %{sentence: "#{verb} sesh:Ticket.save@#{sha}"}
          assert opts[:redirect] == false and opts[:retry] == false
          assert opts[:headers] == [{"authorization", "Bearer private"}]
          rows = [%{"repo" => "sesh", "name" => String.duplicate("€", 6_000)}]
          result = %{"as_of" => %{"sesh" => sha}, key => rows, "other" => "secret"}
          body = %{"ok" => true, "capability" => "ariadne." <> verb, "result" => result}
          {:ok, %{status: 200, body: body}}
        end

        r = call("/internal/v1/sesh/context", body, context_token: fn -> {:ok, "private"} end, context_post: post)
        assert r.status == 200
        assert %{"repo" => "sesh", "as_of" => ^sha, "clipped" => true, "data" => text} = json(r)
        assert String.valid?(text) and byte_size(text) <= 16_000
        refute r.resp_body =~ "secret"
      end
    end

    test "graph requests reject alternate scopes and cross-repository answers" do
      route = "/internal/v1/sesh/context"
      sha = String.duplicate("a", 40)
      body = %{"verb" => "query", "repo" => "sesh", "commit" => sha, "name" => "Ticket"}
      assert call(route, body, [], []).status == 403

      for override <- [
            %{"repo" => "sesh:other"},
            %{"commit" => "main"},
            %{"name" => "x@abc"},
            %{"name" => String.duplicate("x", 121)},
            %{"verb" => "context"},
            %{"verb" => "plan"},
            %{"sentence" => "query x"}
          ] do
        assert call(route, Map.merge(body, override), context_token: fn -> send(self(), :unexpected) end).status == 422
        refute_received :unexpected
      end

      for result <- [%{"as_of" => %{"sesh" => sha, "another" => sha}, "matches" => []}, %{"as_of" => %{"sesh" => sha}, "matches" => [%{"repo" => "another"}]}, %{}] do
        post = fn _, _ -> {:ok, %{status: 200, body: %{"ok" => true, "capability" => "ariadne.query", "result" => result}}} end
        assert call(route, body, context_token: fn -> {:ok, "private"} end, context_post: post).status == 422
      end

      assert call(route, body, context_token: fn -> raise "secret" end).status == 422
    end

    test "init refuses invalid secrets" do
      assert_raise ArgumentError, fn -> Plug.init(secret: "short") end
      assert_raise ArgumentError, fn -> Plug.init([]) end
    end

    test "every route refuses missing, wrong or non-loopback credentials" do
      for path <- ["/internal/v1/sesh/ticket", "/internal/v1/sesh/claim", "/internal/v1/sesh/submit", "/internal/v1/sesh/release", "/internal/v1/sesh/report", "/anything"] do
        for headers <- [[], [{"authorization", "Bearer " <> String.duplicate("cd", 32)}], [{"authorization", @secret}], [{"authorization", "Bearer "}]] do
          conn = call(path, %{"id" => 30}, [], headers ++ [{"content-type", "application/json"}])
          assert conn.status == 403
          assert json(conn) == %{"error" => "refused"}
        end
      end

      remote = conn(:post, "/internal/v1/sesh/ticket", "{}") |> put_req_header("authorization", "Bearer " <> @secret) |> Map.put(:remote_ip, {10, 0, 0, 5})
      assert Plug.call(remote, opts()).status == 403
    end

    test "unknown routes, methods, media types, sizes and JSON are refused" do
      assert call("/healthz", %{}).status == 404
      assert call("/internal/v1/sesh/ticket", "", [], [{"authorization", "Bearer " <> @secret}], :get).status == 404
      assert call("/internal/v1/sesh/ticket", %{"id" => 30}, [], [{"authorization", "Bearer " <> @secret}, {"content-type", "text/plain"}]).status == 415
      assert call("/internal/v1/sesh/ticket", %{"id" => 30}, [], [{"authorization", "Bearer " <> @secret}]).status == 415
      assert call("/internal/v1/sesh/ticket", String.duplicate("x", 9000)).status == 413
      assert call("/internal/v1/sesh/ticket", "{nope").status == 400
      assert call("/internal/v1/sesh/ticket", "[1]").status == 400
    end

    test "the private ticket read carries report approval, but the notification never does" do
      fields = %{
        "readied_by" => "owner-1",
        "approval_scope" => @hash,
        "plan_repo" => "montymi/sesh",
        "plan_files" => ["a.py"],
        "plan_new_files" => []
      }

      approved = issue(%{native_ref: Map.merge(issue().native_ref, fields)})
      fetch = fn ["30"] -> {:ok, [approved]} end
      reply = json(call("/internal/v1/sesh/ticket", %{"id" => 30}, fetch_ticket: fetch))
      assert Map.take(reply, Map.keys(fields)) == fields
      assert Bridge.payload(approved) == {:ok, %{"id" => 30, "ready_revision" => 1, "text_hash" => @hash}}
    end

    test "ticket read returns live adapter data for the ticket asked, in its own session" do
      fetch = fn [id] -> {:ok, [issue(%{id: id, title: "Title", description: "Desc"})]} end
      conn = call("/internal/v1/sesh/ticket", %{"id" => 30}, fetch_ticket: fetch)
      assert conn.status == 200
      assert get_resp_header(conn, "cache-control") == ["no-store"]
      assert json(conn) == %{"id" => 30, "session" => "Sesh", "status" => "ready", "ready_revision" => 1, "text_hash" => @hash, "title" => "Title", "description" => "Desc"}

      other = call("/internal/v1/sesh/ticket", %{"id" => 61}, fetch_ticket: fetch)
      assert other.status == 200
      assert json(other)["id"] == 61

      styx = fn ["60"] -> {:ok, [issue(%{id: "60", native_ref: %{"ready_revision" => 3, "text_hash" => @hash, "session" => "Styx"}})]} end
      assert json(call("/internal/v1/sesh/ticket", %{"id" => 60}, fetch_ticket: styx))["session"] == "Styx"

      for bad <- [0, -1, 1.5, "30", nil, 2_147_483_648] do
        assert call("/internal/v1/sesh/ticket", %{"id" => bad}, fetch_ticket: fetch).status == 422, inspect(bad)
      end

      assert call("/internal/v1/sesh/ticket", %{"id" => 30, "extra" => 1}, fetch_ticket: fetch).status == 422
      assert call("/internal/v1/sesh/ticket", %{"id" => 30}, fetch_ticket: fn _ -> {:error, :sesh_transport} end).status == 502
      assert call("/internal/v1/sesh/ticket", %{"id" => 30}, fetch_ticket: fn _ -> {:ok, [issue(%{native_ref: nil})]} end).status == 502
    end

    test "claim passes exact revision, hash and the durable nonce through Execution" do
      parent = self()
      nonce = String.duplicate("1", 32)

      claim = fn ticket, revision, hash, opts ->
        send(parent, {:claim, ticket, revision, hash, opts})
        {:ok, @receipt}
      end

      body = %{"id" => 30, "ready_revision" => 1, "text_hash" => @hash, "nonce" => nonce}
      conn = call("/internal/v1/sesh/claim", body, claim: claim)
      assert conn.status == 200 and json(conn) == @receipt
      assert_receive {:claim, 30, 1, @hash, [nonce: ^nonce]}

      assert call("/internal/v1/sesh/claim", Map.put(body, "title", "x"), claim: claim).status == 422
      for bad <- [0, -1, 1.5, "30", nil, 2_147_483_648], do: assert(call("/internal/v1/sesh/claim", Map.put(body, "id", bad), claim: claim).status == 422, inspect(bad))
      refute_receive {:claim, _, _, _, _}

      # any ticket reaches Execution with its own id; the signed statement already bound which are permitted
      assert call("/internal/v1/sesh/claim", Map.put(body, "id", 61), claim: claim).status == 200
      assert_receive {:claim, 61, 1, @hash, [nonce: ^nonce]}
    end

    test "claim failure outcomes distinguish provable refusal from uncertainty" do
      body = %{"id" => 30, "ready_revision" => 1, "text_hash" => @hash, "nonce" => String.duplicate("1", 32)}
      run = fn reason -> call("/internal/v1/sesh/claim", body, claim: fn _, _, _, _ -> {:error, reason} end) end

      for reason <- [{:sesh_refused, 409}, :invalid_claim_binding, :sesh_auth_unavailable] do
        conn = run.(reason)
        assert conn.status == 409
        assert json(conn)["outcome"] == "refused"
      end

      for reason <- [:sesh_transport_uncertain, :invalid_claim_receipt, :anything] do
        conn = run.(reason)
        assert conn.status == 502
        assert json(conn) == %{"error" => "sesh_uncertain", "outcome" => "uncertain"}
      end
    end

    test "claim and submit use real Execution validation when no function is injected" do
      bad = %{"id" => 30, "ready_revision" => "1", "text_hash" => @hash, "nonce" => "x"}
      conn = call("/internal/v1/sesh/claim", bad)
      assert conn.status == 409 and json(conn)["error"] == "invalid_claim_binding"

      conn = call("/internal/v1/sesh/submit", %{"claim" => %{@receipt | "claim_id" => 0}, "pr" => "https://github.com/montymi/sesh/pull/1"})
      assert conn.status == 502 and json(conn)["outcome"] == "uncertain"
    end

    test "submit requires the exact claim receipt" do
      parent = self()

      submit = fn receipt, pr ->
        send(parent, {:submit, receipt, pr})
        {:ok, true}
      end

      pr = "https://github.com/montymi/sesh/pull/9"
      conn = call("/internal/v1/sesh/submit", %{"claim" => @receipt, "pr" => pr}, submit: submit)
      assert conn.status == 200 and json(conn) == %{"ok" => true}
      assert_receive {:submit, @receipt, ^pr}

      for claim <- [
            Map.delete(@receipt, "nonce"),
            Map.put(@receipt, "extra", 1),
            %{@receipt | "service" => "other"},
            %{@receipt | "id" => 0},
            %{@receipt | "id" => "30"},
            %{@receipt | "id" => 2_147_483_648},
            "x"
          ] do
        conn = call("/internal/v1/sesh/submit", %{"claim" => claim, "pr" => pr}, submit: submit)
        assert conn.status == 422
      end

      assert call("/internal/v1/sesh/submit", %{"claim" => @receipt}, submit: submit).status == 422
      refute_receive {:submit, _, _}

      # a receipt for another ticket is a receipt like any other: the service name must be this service's
      other = %{@receipt | "id" => 61}
      assert call("/internal/v1/sesh/submit", %{"claim" => other, "pr" => pr}, submit: submit).status == 200
      assert_receive {:submit, ^other, ^pr}
      conn = call("/internal/v1/sesh/submit", %{"claim" => @receipt, "pr" => pr}, submit: fn _, _ -> {:error, :submission_unconfirmed} end)
      assert conn.status == 502 and json(conn)["outcome"] == "uncertain"
      conn = call("/internal/v1/sesh/submit", %{"claim" => @receipt, "pr" => pr}, submit: fn _, _ -> {:error, {:sesh_refused, 409}} end)
      assert conn.status == 409
    end

    test "release requires the exact claim receipt and a reason, and answers as submit does" do
      parent = self()

      release = fn receipt, reason ->
        send(parent, {:release, receipt, reason})
        {:ok, true}
      end

      conn = call("/internal/v1/sesh/release", %{"claim" => @receipt, "reason" => "worker_patch_budget"}, release: release)
      assert conn.status == 200 and json(conn) == %{"ok" => true}
      assert_receive {:release, @receipt, "worker_patch_budget"}

      for claim <- [
            Map.delete(@receipt, "nonce"),
            Map.put(@receipt, "extra", 1),
            %{@receipt | "service" => "other"},
            %{@receipt | "id" => 0},
            %{@receipt | "id" => "30"},
            %{@receipt | "id" => 2_147_483_648},
            "x"
          ] do
        conn = call("/internal/v1/sesh/release", %{"claim" => claim, "reason" => "worker_failed"}, release: release)
        assert conn.status == 422
      end

      for body <- [
            %{"claim" => @receipt},
            %{"claim" => @receipt, "reason" => 5},
            %{"claim" => @receipt, "reason" => nil},
            %{"claim" => @receipt, "reason" => "worker_failed", "extra" => 1},
            %{"reason" => "worker_failed"}
          ] do
        assert call("/internal/v1/sesh/release", body, release: release).status == 422
      end

      refute_receive {:release, _, _}

      refused = call("/internal/v1/sesh/release", %{"claim" => @receipt, "reason" => "worker_failed"}, release: fn _, _ -> {:error, :release_not_granted} end)
      assert refused.status == 409 and json(refused)["outcome"] == "refused" and json(refused)["error"] == "release_not_granted"

      sesh = call("/internal/v1/sesh/release", %{"claim" => @receipt, "reason" => "worker_failed"}, release: fn _, _ -> {:error, {:sesh_refused, 409}} end)
      assert sesh.status == 409 and json(sesh)["outcome"] == "refused"

      lost = call("/internal/v1/sesh/release", %{"claim" => @receipt, "reason" => "worker_failed"}, release: fn _, _ -> {:error, :release_unconfirmed} end)
      assert lost.status == 502 and json(lost)["outcome"] == "uncertain"
    end

    test "report requires the exact claim receipt and text, and answers as release does" do
      parent = self()

      report = fn receipt, rows ->
        send(parent, {:report, receipt, rows})
        {:ok, true}
      end

      conn = call("/internal/v1/sesh/report", %{"claim" => @receipt, "report" => "F1 x"}, report: report)
      assert conn.status == 200 and json(conn) == %{"ok" => true}
      assert_receive {:report, @receipt, "F1 x"}

      for body <- [
            %{"claim" => Map.delete(@receipt, "nonce"), "report" => "F1 x"},
            %{"claim" => %{@receipt | "service" => "other"}, "report" => "F1 x"},
            %{"claim" => %{@receipt | "id" => 0}, "report" => "F1 x"},
            %{"claim" => @receipt, "report" => 5},
            %{"claim" => @receipt},
            %{"claim" => @receipt, "report" => "F1 x", "extra" => 1}
          ] do
        assert call("/internal/v1/sesh/report", body, report: report).status == 422
      end

      refute_receive {:report, _, _}

      lost = call("/internal/v1/sesh/report", %{"claim" => @receipt, "report" => "F1 x"}, report: fn _, _ -> {:error, :sesh_transport_uncertain} end)
      assert lost.status == 502 and json(lost)["outcome"] == "uncertain"

      # with no function injected, the real validation runs; the default policy does not list sesh.report@1
      conn = call("/internal/v1/sesh/report", %{"claim" => @receipt, "report" => "F1 x"})
      assert conn.status == 409 and json(conn)["error"] == "report_not_granted"
    end

    test "release uses real Execution validation when no function is injected" do
      # the default policy does not list sesh.release@1, so Sesh is never asked
      conn = call("/internal/v1/sesh/release", %{"claim" => @receipt, "reason" => "worker_failed"})
      assert conn.status == 409 and json(conn)["error"] == "release_not_granted"
    end
  end
end
