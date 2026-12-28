defmodule SymphonyElixir.Sesh.Adapter do
  @moduledoc """
  Read-only tracker through Charon Connect. Any ticket, in any session shared with this service: which one
  runs is decided by the owner's approval and the signed statement, never by this reader. No ticket is
  dispatchable here; claiming and submitting go through `SymphonyElixir.Sesh.Execution`. Where Connect lives
  comes from the operator policy (`SymphonyElixir.Sesh.Policy`).
  """
  @behaviour SymphonyElixir.Tracker
  alias SymphonyElixir.Sesh.{Policy, ServiceAuth}
  alias SymphonyElixir.Tracker.Issue

  # This adapter's own protocol: the Sesh `tickets` capability and the ticket states Sesh defines.
  @capability "sesh.tickets"
  @states ~w(open ready doing review done)
  @max_id 2_147_483_647

  @impl true
  def validate_config(%{active_states: active, terminal_states: terminal}) do
    if active == ["ready"] and terminal == ["done"],
      do: :ok,
      else: {:error, :invalid_sesh_states}
  end

  @impl true
  def secret_environment_names(_settings), do: ["STYX_SERVICE_ACCESS_TOKEN", "STYX_SERVICE_PRIVATE_KEY"]

  @impl true
  def fetch_issues_by_states([]), do: {:ok, []}

  def fetch_issues_by_states(states) when is_list(states) do
    if Enum.all?(states, &(&1 in @states)),
      do: states |> Enum.uniq() |> collect(&read_state/1),
      else: {:error, :invalid_sesh_state}
  end

  # Whatever the server returns, only the states asked for.
  defp read_state(state) do
    with {:ok, body} <- request("tickets " <> state),
         {:ok, issues} <- normalize_list(body) do
      {:ok, Enum.filter(issues, &(&1.state == state))}
    end
  end

  @impl true
  def fetch_issues_by_ids([]), do: {:ok, []}

  def fetch_issues_by_ids(ids) when is_list(ids) do
    if Enum.all?(ids, &valid_id?/1),
      do: ids |> Enum.uniq() |> collect(&read_id/1),
      else: {:error, :invalid_sesh_ticket_id}
  end

  defp read_id(id) do
    with {:ok, body} <- request("tickets #" <> id),
         {:ok, issue} <- normalize(body) do
      {:ok, [issue]}
    end
  end

  defp valid_id?(id) when is_binary(id) do
    case Integer.parse(id) do
      {n, ""} -> n in 1..@max_id and Integer.to_string(n) == id
      _ -> false
    end
  end

  defp valid_id?(_), do: false

  defp collect(items, fun) do
    Enum.reduce_while(items, {:ok, []}, fn item, {:ok, acc} ->
      case fun.(item) do
        {:ok, issues} -> {:cont, {:ok, acc ++ issues}}
        {:error, _} = error -> {:halt, error}
      end
    end)
  end

  defp request(sentence) do
    with {:ok, policy} <- Policy.fetch(),
         {:ok, token} <- ServiceAuth.token() do
      url = policy.connect_origin <> "/rest/v1/capabilities/" <> @capability <> "/invoke"

      case Req.post(url, json: %{sentence: sentence}, headers: [{"authorization", "Bearer " <> token}], redirect: false, retry: false, receive_timeout: 10_000) do
        {:ok, %{status: 200, body: body}} -> {:ok, body}
        {:ok, %{status: status}} -> {:error, {:sesh_http, status}}
        {:error, _} -> {:error, :sesh_transport}
      end
    end
  end

  @doc """
  One ticket as `tickets #<id>` returns it, with its text and comments. This is the read the controller
  re-verifies against; the comments are checked but never passed on as approval text.
  """
  @spec normalize(term()) :: {:ok, Issue.t()} | {:error, atom()}
  def normalize(%{"ok" => true, "capability" => @capability, "result" => %{"items" => [item]}}) do
    with %{"description" => description, "comments" => comments} <- item,
         {:ok, issue} <- summary(item),
         true <- is_binary(description),
         true <- is_list(comments) and Enum.all?(comments, &valid_comment?/1) do
      fields =
        if String.starts_with?(description, "Symphony-Report") do
          Map.take(item, ~w(readied_by approval_scope plan_repo plan_files plan_new_files))
        else
          %{}
        end

      {:ok, %{issue | description: description, native_ref: Map.merge(issue.native_ref, fields)}}
    else
      _ -> {:error, :invalid_sesh_ticket}
    end
  end

  def normalize(_), do: {:error, :invalid_sesh_response}

  @doc """
  Tickets as a list read (`tickets ready`) returns them: no text and no comments, only what a wake-up needs
  (id, session, state, revision, hash).
  """
  @spec normalize_list(term()) :: {:ok, [Issue.t()]} | {:error, atom()}
  def normalize_list(%{"ok" => true, "capability" => @capability, "result" => %{"items" => items}}) when is_list(items) do
    Enum.reduce_while(items, {:ok, []}, fn item, {:ok, acc} ->
      case summary(item) do
        {:ok, issue} -> {:cont, {:ok, acc ++ [issue]}}
        _ -> {:halt, {:error, :invalid_sesh_ticket}}
      end
    end)
  end

  def normalize_list(_), do: {:error, :invalid_sesh_response}

  defp summary(%{
         "id" => id,
         "session" => session,
         "title" => title,
         "status" => state,
         "ready_revision" => revision,
         "text_hash" => hash
       }) do
    if numbers?(id, revision) and text?(session, title, state, hash),
      do: {:ok, build(id, session, title, state, revision, hash)},
      else: {:error, :invalid_sesh_ticket}
  end

  defp summary(_), do: {:error, :invalid_sesh_ticket}

  defp numbers?(id, revision), do: is_integer(id) and id in 1..@max_id and is_integer(revision) and revision >= 0

  defp text?(session, title, state, hash) do
    present?(session) and byte_size(session) <= 100 and present?(title) and state in @states and is_binary(hash) and
      Regex.match?(~r/^sha256:[0-9a-f]{64}$/, hash)
  end

  defp present?(value), do: is_binary(value) and String.trim(value) != ""

  defp build(id, session, title, state, revision, hash) do
    %Issue{
      id: Integer.to_string(id),
      identifier: "SESH-" <> Integer.to_string(id),
      title: title,
      description: nil,
      state: state,
      native_ref: %{"ready_revision" => revision, "text_hash" => hash, "session" => session},
      dispatchable: false
    }
  end

  defp valid_comment?(%{"text" => text}), do: is_binary(text)
  defp valid_comment?(_), do: false
end
