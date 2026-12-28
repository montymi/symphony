defmodule SymphonyElixir.Sesh.Bridge.Plug do
  @moduledoc """
  Loopback-only private API for the trusted controller. Every route requires the
  shared bearer secret and a loopback peer; there is no unauthenticated route.
  It exposes bounded Ariadne reads, the live ticket read and exact-revision claim/submit via
  `SymphonyElixir.Sesh.Execution` (idempotency keys and receipts included).
  The controller supplies the graph scope. No ticket text or grant data is accepted.
  """
  @behaviour Plug
  import Plug.Conn
  alias SymphonyElixir.Sesh.{Adapter, Bridge, Execution, Policy}

  @routes %{
    "/internal/v1/sesh/context" => :context,
    "/internal/v1/sesh/ticket" => :ticket,
    "/internal/v1/sesh/claim" => :claim,
    "/internal/v1/sesh/submit" => :submit,
    "/internal/v1/sesh/release" => :release,
    "/internal/v1/sesh/report" => :report
  }
  @receipt_keys ~w(claim_id expires_at id nonce ready_revision service text_hash)

  @impl true
  def init(opts) do
    if Bridge.secret?(Keyword.get(opts, :secret)),
      do: opts,
      else: raise(ArgumentError, "invalid bridge secret")
  end

  @impl true
  def call(conn, opts) do
    with :ok <- authorize(conn, Keyword.fetch!(opts, :secret)),
         {:ok, route} <- route(conn),
         {:ok, body} <- read_json(conn) do
      {status, reply} = handle(route, body, opts)
      respond(conn, status, reply)
    else
      {:error, status, code} -> respond(conn, status, %{"error" => code})
    end
  end

  defp authorize(%Plug.Conn{remote_ip: {127, 0, 0, 1}} = conn, secret) do
    case get_req_header(conn, "authorization") do
      ["Bearer " <> given] -> if Plug.Crypto.secure_compare(given, secret), do: :ok, else: {:error, 403, "refused"}
      _ -> {:error, 403, "refused"}
    end
  end

  defp authorize(_conn, _secret), do: {:error, 403, "refused"}

  defp route(%Plug.Conn{method: "POST", request_path: path}) do
    case @routes do
      %{^path => route} -> {:ok, route}
      _ -> {:error, 404, "not_found"}
    end
  end

  defp route(_), do: {:error, 404, "not_found"}

  defp read_json(conn) do
    with ["application/json"] <- get_req_header(conn, "content-type"),
         {:ok, raw, _conn} <- read_body(conn, length: 8192, read_length: 8192),
         {:ok, %{} = body} <- Jason.decode(raw) do
      {:ok, body}
    else
      {:more, _, _} -> {:error, 413, "too_large"}
      {:ok, _} -> {:error, 400, "invalid_json"}
      {:error, _} -> {:error, 400, "invalid_json"}
      _ -> {:error, 415, "unsupported_media"}
    end
  end

  defp handle(:context, body, opts) do
    case Bridge.Ariadne.read(body, opts) do
      {:ok, result} -> {200, result}
      :error -> {422, %{"error" => "context_refused", "outcome" => "refused"}}
    end
  end

  defp handle(:ticket, %{"id" => id} = body, opts) when is_integer(id) and id in 1..2_147_483_647 and map_size(body) == 1 do
    fetch = Keyword.get(opts, :fetch_ticket, &Adapter.fetch_issues_by_ids/1)

    case fetch.([Integer.to_string(id)]) do
      {:ok, [%{native_ref: %{"ready_revision" => _, "text_hash" => _, "session" => _}} = issue]} ->
        {200, ticket_reply(id, issue)}

      _ ->
        {502, %{"error" => "ticket_unavailable"}}
    end
  end

  defp handle(:claim, %{"id" => id, "nonce" => nonce, "ready_revision" => revision, "text_hash" => hash} = body, opts)
       when is_integer(id) and id in 1..2_147_483_647 and map_size(body) == 4 do
    claim = Keyword.get(opts, :claim, &Execution.claim/4)

    case claim.(id, revision, hash, nonce: nonce) do
      {:ok, receipt} -> {200, receipt}
      {:error, reason} -> failure(reason)
    end
  end

  defp handle(:submit, %{"claim" => %{"id" => id} = receipt, "pr" => pr} = body, opts)
       when is_integer(id) and id in 1..2_147_483_647 and map_size(body) == 2 do
    submit = Keyword.get(opts, :submit, &Execution.submit/2)

    if receipt |> Map.keys() |> Enum.sort() == @receipt_keys and service?(receipt) do
      case submit.(receipt, pr) do
        {:ok, true} -> {200, %{"ok" => true}}
        {:error, reason} -> failure(reason)
      end
    else
      {422, %{"error" => "invalid_request", "outcome" => "refused"}}
    end
  end

  defp handle(:release, %{"claim" => %{"id" => id} = receipt, "reason" => reason} = body, opts)
       when is_integer(id) and id in 1..2_147_483_647 and is_binary(reason) and map_size(body) == 2 do
    release = Keyword.get(opts, :release, &Execution.release/2)

    if receipt |> Map.keys() |> Enum.sort() == @receipt_keys and service?(receipt) do
      case release.(receipt, reason) do
        {:ok, true} -> {200, %{"ok" => true}}
        {:error, reason} -> failure(reason)
      end
    else
      {422, %{"error" => "invalid_request", "outcome" => "refused"}}
    end
  end

  defp handle(:report, %{"claim" => %{"id" => id} = receipt, "report" => rows} = body, opts)
       when is_integer(id) and id in 1..2_147_483_647 and is_binary(rows) and map_size(body) == 2 do
    report = Keyword.get(opts, :report, &Execution.report/2)

    if receipt |> Map.keys() |> Enum.sort() == @receipt_keys and service?(receipt) do
      case report.(receipt, rows) do
        {:ok, true} -> {200, %{"ok" => true}}
        {:error, reason} -> failure(reason)
      end
    else
      {422, %{"error" => "invalid_request", "outcome" => "refused"}}
    end
  end

  defp handle(_route, _body, _opts), do: {422, %{"error" => "invalid_request", "outcome" => "refused"}}

  defp ticket_reply(id, %{native_ref: ref} = issue) do
    Map.merge(
      %{
        "id" => id,
        "session" => ref["session"],
        "status" => issue.state,
        "ready_revision" => ref["ready_revision"],
        "text_hash" => ref["text_hash"],
        "title" => issue.title,
        "description" => issue.description
      },
      Map.take(ref, ~w(readied_by approval_scope plan_repo plan_files plan_new_files))
    )
  end

  # The receipt must name this service: who it is comes from the operator policy.
  defp service?(%{"service" => service}) do
    match?({:ok, %Policy{service_id: ^service}}, Policy.fetch())
  end

  # "refused" means provably no Sesh effect. Everything else may have written.
  defp failure({:sesh_refused, _}), do: {409, %{"error" => "sesh_refused", "outcome" => "refused"}}
  defp failure(:invalid_claim_binding), do: {409, %{"error" => "invalid_claim_binding", "outcome" => "refused"}}
  defp failure(:sesh_auth_unavailable), do: {409, %{"error" => "sesh_auth_unavailable", "outcome" => "refused"}}
  defp failure(:release_not_granted), do: {409, %{"error" => "release_not_granted", "outcome" => "refused"}}
  defp failure(:report_not_granted), do: {409, %{"error" => "report_not_granted", "outcome" => "refused"}}
  defp failure(:policy_not_configured), do: {409, %{"error" => "policy_not_configured", "outcome" => "refused"}}
  defp failure(_), do: {502, %{"error" => "sesh_uncertain", "outcome" => "uncertain"}}

  defp respond(conn, status, body) do
    conn
    |> put_resp_content_type("application/json")
    |> put_resp_header("cache-control", "no-store")
    |> send_resp(status, Jason.encode!(body))
    |> halt()
  end
end
