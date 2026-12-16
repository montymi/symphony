defmodule SymphonyElixir.Sesh.Bridge.Poller do
  @moduledoc """
  Symphony's own Sesh polling for the controller bridge. Each cycle reads the
  `ready` tickets through the Sesh adapter and wakes the controller with
  `{id, ready_revision, text_hash}` only. It never claims, launches or submits.
  """
  use GenServer
  require Logger
  alias SymphonyElixir.Sesh.{Adapter, Bridge}

  @interval 30_000

  @spec start_link(keyword()) :: GenServer.on_start()
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))

  @impl true
  def init(opts) do
    send(self(), :poll)
    {:ok, opts}
  end

  @impl true
  def handle_info(:poll, opts) do
    results = poll_once(opts)
    Logger.info("sesh bridge poll: " <> summary(results))
    Process.send_after(self(), :poll, Keyword.get(opts, :interval, @interval))
    {:noreply, opts}
  end

  @spec poll_once(keyword()) :: [{:ok, String.t()} | {:error, term()}]
  def poll_once(opts) do
    fetch = Keyword.get(opts, :fetch, &Adapter.fetch_issues_by_states/1)
    notify = Keyword.get(opts, :notify, &Bridge.notify/2)

    case fetch.(["ready"]) do
      {:ok, issues} ->
        issues
        |> Enum.filter(&match?({:ok, _}, Bridge.payload(&1)))
        |> Enum.map(&notify.(&1, Keyword.take(opts, [:url, :secret, :post])))

      {:error, reason} ->
        [{:error, {:fetch, reason}}]
    end
  end

  defp summary([]), do: "no ready tickets"
  defp summary(results), do: Enum.map_join(results, ",", &describe/1)
  defp describe({:ok, status}), do: status
  defp describe({:error, {kind, _}}) when is_atom(kind), do: Atom.to_string(kind)
  defp describe({:error, kind}) when is_atom(kind), do: Atom.to_string(kind)
end
