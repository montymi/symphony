defmodule SymphonyElixir.Sesh.Bridge do
  @moduledoc """
  Private bridge between Symphony's own Sesh polling and the trusted Node
  controller. Off unless `SYMPHONY_SESH_DISPATCH=enabled`; any other value, or an
  invalid private configuration, starts nothing.

  Two loopback-only listeners share one 32-byte hex secret
  (`SYMPHONY_BRIDGE_SECRET`):

    * the controller listener (default 127.0.0.1:8082) receives ONLY
      `{"id", "ready_revision", "text_hash"}` from `notify/2`;
    * `SymphonyElixir.Sesh.Bridge.Plug` (default 127.0.0.1:8083) lets the
      controller re-read the live ticket and perform exact-revision claim and
      submission through `SymphonyElixir.Sesh.Execution`.

  The Sesh adapter still reports `dispatchable: false` and the worker boundary
  still refuses the inherited runner; neither is touched here.
  """
  alias SymphonyElixir.Tracker.Issue

  @flag "SYMPHONY_SESH_DISPATCH"
  @statuses ~w(accepted busy refused reconcile_required)
  @reserved_ports [8080, 8081]

  @spec enabled?(map()) :: boolean()
  def enabled?(env), do: Map.get(env, @flag) == "enabled"

  @type child :: {module(), keyword()}

  @spec start_specs(map(), keyword()) :: :disabled | {:ok, [child()]} | {:error, :invalid_bridge_config}
  def start_specs(env, opts \\ []) do
    if enabled?(env), do: configured_specs(env, opts), else: :disabled
  end

  defp configured_specs(env, opts) do
    secret = Map.get(env, "SYMPHONY_BRIDGE_SECRET", "")
    reserved = [parse_port(Map.get(env, "PORT", "")) | @reserved_ports]

    with true <- secret?(secret),
         controller when controller != nil <- parse_port(Map.get(env, "SYMPHONY_BRIDGE_CONTROLLER_PORT", "8082")),
         elixir when elixir != nil <- parse_port(Map.get(env, "SYMPHONY_BRIDGE_ELIXIR_PORT", "8083")),
         true <- controller != elixir and controller not in reserved and elixir not in reserved do
      plug_opts = Keyword.merge([secret: secret], Keyword.take(opts, [:fetch_ticket, :claim, :submit, :release, :report]))
      url = "http://127.0.0.1:#{controller}"
      poller_opts = Keyword.merge([secret: secret, url: url], Keyword.take(opts, [:interval, :fetch, :notify]))

      {:ok,
       [
         {Bandit, plug: {SymphonyElixir.Sesh.Bridge.Plug, plug_opts}, ip: {127, 0, 0, 1}, port: elixir, scheme: :http},
         {SymphonyElixir.Sesh.Bridge.Poller, poller_opts}
       ]}
    else
      _ -> {:error, :invalid_bridge_config}
    end
  end

  @doc false
  @spec secret?(term()) :: boolean()
  def secret?(secret), do: is_binary(secret) and Regex.match?(~r/^[0-9a-f]{64}$/, secret)

  defp parse_port(raw) do
    case Integer.parse(raw) do
      {port, ""} when port in 1024..65_535 -> port
      _ -> nil
    end
  end

  @doc """
  The only data that leaves Elixir towards the controller. The controller treats
  it as a wake-up hint and re-reads the live ticket itself.
  """
  @spec payload(Issue.t() | term()) :: {:ok, map()} | {:error, :not_ready_ticket}
  def payload(%Issue{id: id, state: "ready", native_ref: %{"ready_revision" => revision, "text_hash" => hash}})
      when is_binary(id) and is_integer(revision) and revision in 1..2_147_483_647 and is_binary(hash) do
    with {ticket, ""} <- Integer.parse(id),
         true <- ticket in 1..2_147_483_647 and Integer.to_string(ticket) == id,
         true <- Regex.match?(~r/^sha256:[0-9a-f]{64}$/, hash) do
      {:ok, %{"id" => ticket, "ready_revision" => revision, "text_hash" => hash}}
    else
      _ -> {:error, :not_ready_ticket}
    end
  end

  def payload(_), do: {:error, :not_ready_ticket}

  @spec notify(Issue.t() | term(), keyword()) :: {:ok, String.t()} | {:error, term()}
  def notify(issue, opts) do
    post = Keyword.get(opts, :post, &Req.post/2)
    url = Keyword.fetch!(opts, :url)
    secret = Keyword.fetch!(opts, :secret)

    with {:ok, payload} <- payload(issue) do
      case post.(url <> "/internal/v1/sesh-dispatch",
             json: payload,
             headers: [{"authorization", "Bearer " <> secret}],
             retry: false,
             redirect: false,
             receive_timeout: 10_000
           ) do
        {:ok, %{status: status, body: %{"status" => reply}}} when status in [200, 202] and reply in @statuses ->
          {:ok, reply}

        {:ok, %{status: status}} ->
          {:error, {:controller_http, status}}

        _ ->
          {:error, :controller_unreachable}
      end
    end
  rescue
    _ -> {:error, :controller_unreachable}
  end
end
