defmodule SymphonyElixir.Sesh.Adapter do
  @moduledoc """
  Read-only bootstrap tracker through Charon Connect. No ticket is dispatchable
  until Sesh exposes an atomic revision-bound claim and worker isolation is verified.
  """
  @behaviour SymphonyElixir.Tracker
  alias SymphonyElixir.Tracker.Issue

  @endpoint "https://connect.montymi.com/rest/v1/capabilities/sesh.tickets/invoke"
  @token_env "STYX_SERVICE_ACCESS_TOKEN"
  @states ~w(open ready doing review done)

  @impl true
  def validate_config(%{active_states: active, terminal_states: terminal}) do
    if active == ["ready"] and terminal == ["done"],
      do: :ok,
      else: {:error, :invalid_sesh_states}
  end

  @impl true
  def secret_environment_names(_settings), do: [@token_env]

  @impl true
  def fetch_issues_by_states([]), do: {:ok, []}

  def fetch_issues_by_states(states) do
    # Bootstrap is explicitly scoped to a single globally identified ticket.
    with {:ok, issues} <- fetch_issues_by_ids(["30"]) do
      {:ok, Enum.filter(issues, &(&1.state in states))}
    end
  end

  @impl true
  def fetch_issues_by_ids([]), do: {:ok, []}

  def fetch_issues_by_ids(ids) do
    if Enum.all?(ids, &(&1 == "30")) do
      with {:ok, body} <- request("tickets #30"),
           {:ok, issue} <- normalize(body) do
        {:ok, [issue]}
      end
    else
      {:error, :outside_sesh_bootstrap_scope}
    end
  end

  defp request(sentence) do
    case System.get_env(@token_env) do
      token when is_binary(token) and byte_size(token) > 0 ->
        case Req.post(@endpoint,
               json: %{sentence: sentence},
               headers: [{"authorization", "Bearer " <> token}],
               redirect: false,
               retry: false,
               receive_timeout: 10_000
             ) do
          {:ok, %{status: 200, body: body}} -> {:ok, body}
          {:ok, %{status: status}} -> {:error, {:sesh_http, status}}
          {:error, _} -> {:error, :sesh_transport}
        end

      _ ->
        {:error, :missing_styx_service_access_token}
    end
  end

  @doc false
  def normalize(%{
        "ok" => true,
        "capability" => "sesh.tickets",
        "result" => %{"items" => [item]}
      }) do
    with %{
           "id" => 30,
           "session" => "Sesh",
           "title" => title,
           "description" => description,
           "status" => state,
           "ready_revision" => revision,
           "text_hash" => hash,
           "comments" => comments
         } <- item,
         true <- is_binary(title) and byte_size(String.trim(title)) > 0,
         true <- is_binary(description) and state in @states,
         true <- is_integer(revision) and revision >= 0,
         true <- is_binary(hash) and Regex.match?(~r/^sha256:[0-9a-f]{64}$/, hash),
         true <- is_list(comments) and Enum.all?(comments, &valid_comment?/1) do
      {:ok,
       %Issue{
         id: "30",
         identifier: "SESH-30",
         title: title,
         description: Enum.join([description | Enum.map(comments, & &1["text"])], "\n\n"),
         state: state,
         native_ref: %{"ready_revision" => revision, "text_hash" => hash},
         dispatchable: false
       }}
    else
      _ -> {:error, :invalid_sesh_ticket}
    end
  end

  def normalize(_), do: {:error, :invalid_sesh_response}

  defp valid_comment?(%{"text" => text}), do: is_binary(text)
  defp valid_comment?(_), do: false
end
