defmodule SymphonyElixir.Sesh.Policy do
  @moduledoc """
  The operator policy, as the Sesh bridge reads it. It is the same document the Node controller loads
  (`deploy/POLICY.md`, `deploy/worker/policy.mjs`), so who Symphony is, where it invokes capabilities and
  which grants it may hold are data, never constants in this code.

  Set `SYMPHONY_POLICY_FILE` (absolute path) or `SYMPHONY_POLICY` (inline JSON), not both. Only the fields
  this side needs are read: `service` (id, issuer, grants, read_only_grants, context_grants, worker_context_grants) and `connect`
  (origin, issuer). Node validates the whole document at boot; if it refuses, so does this side by
  construction, because both read the same text. With no policy configured every call here refuses
  (`:policy_not_configured`). The digest is the SHA-256 of the raw text, the same one Node reports.
  """

  @key {__MODULE__, :policy}
  @max_bytes 1_048_576
  @name ~r/^[a-z][a-z0-9-]{0,39}$/
  @grant ~r/^[a-z0-9][a-z0-9._-]{0,62}@[0-9]{1,3}$/
  @origin ~r|^https://[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[1-9][0-9]{0,4})?$|
  @subject ~r/^[0-9]{1,30}$/

  defstruct [
    :digest,
    :service_id,
    :service_issuer,
    :styx_subject,
    :app,
    :connect_origin,
    :issuer,
    grants: [],
    read_only_grants: [],
    context_grants: [],
    worker_context_grants: []
  ]

  @type t :: %__MODULE__{
          digest: String.t(),
          service_id: String.t(),
          service_issuer: String.t(),
          styx_subject: String.t(),
          app: String.t(),
          connect_origin: String.t(),
          issuer: String.t(),
          grants: [String.t()],
          read_only_grants: [String.t()],
          context_grants: [String.t()],
          worker_context_grants: [String.t()]
        }

  @doc "Read the policy from the environment: `:unset` when neither variable is set."
  @spec load(%{optional(String.t()) => String.t()}) :: {:ok, t()} | :unset | {:error, :invalid_policy}
  def load(env \\ System.get_env()) do
    case {Map.get(env, "SYMPHONY_POLICY_FILE"), Map.get(env, "SYMPHONY_POLICY")} do
      {nil, nil} -> :unset
      {file, nil} -> from_file(file)
      {nil, text} -> from_text(text)
      _both -> {:error, :invalid_policy}
    end
  end

  @doc "Load the policy and make it the one this node uses."
  @spec boot(%{optional(String.t()) => String.t()}) :: {:ok, t()} | :unset | {:error, :invalid_policy}
  def boot(env \\ System.get_env()) do
    with {:ok, policy} <- load(env) do
      configure(policy)
      {:ok, policy}
    end
  end

  @spec configure(t()) :: :ok
  def configure(%__MODULE__{} = policy), do: :persistent_term.put(@key, policy)

  @spec reset() :: :ok
  def reset do
    :persistent_term.erase(@key)
    :ok
  end

  @spec fetch() :: {:ok, t()} | {:error, :policy_not_configured}
  def fetch do
    case :persistent_term.get(@key, nil) do
      %__MODULE__{} = policy -> {:ok, policy}
      nil -> {:error, :policy_not_configured}
    end
  end

  @doc "Parse the policy text. The digest covers exactly these bytes."
  @spec from_text(term()) :: {:ok, t()} | {:error, :invalid_policy}
  def from_text(text) when is_binary(text) and byte_size(text) <= @max_bytes do
    case Jason.decode(text) do
      {:ok, %{} = doc} -> parse(doc, text)
      _ -> {:error, :invalid_policy}
    end
  end

  def from_text(_), do: {:error, :invalid_policy}

  defp from_file(file) when is_binary(file) do
    with :absolute <- Path.type(file),
         {:ok, %File.Stat{type: :regular, size: size}} when size <= @max_bytes <- File.stat(file),
         {:ok, text} <- File.read(file) do
      from_text(text)
    else
      _ -> {:error, :invalid_policy}
    end
  end

  defp parse(%{"version" => 1, "service" => %{} = service, "connect" => %{} = connect}, text) do
    with {:ok, identity} <- identity(service),
         {:ok, grants} <- grants(service),
         {:ok, origin, issuer} <- connect(connect) do
      {:ok,
       %__MODULE__{
         digest: Base.encode16(:crypto.hash(:sha256, text), case: :lower),
         service_id: identity.id,
         service_issuer: identity.issuer,
         styx_subject: identity.subject,
         app: grants.app,
         grants: grants.grants,
         read_only_grants: grants.read_only,
         context_grants: grants.context,
         worker_context_grants: grants.worker,
         connect_origin: origin,
         issuer: issuer
       }}
    end
  end

  defp parse(_doc, _text), do: {:error, :invalid_policy}

  defp identity(%{"id" => id, "issuer" => issuer, "styx_subject" => subject}) when is_binary(id) and is_binary(issuer) and is_binary(subject) do
    if Regex.match?(@name, id) and Regex.match?(@name, issuer) and Regex.match?(@subject, subject),
      do: {:ok, %{id: id, issuer: issuer, subject: subject}},
      else: {:error, :invalid_policy}
  end

  defp identity(_), do: {:error, :invalid_policy}

  @worker_grants Enum.map(~w(coverage crypto impact outline overlap radar scope xray), &("ariadne." <> &1 <> "@1"))

  # One app's verbs; a read-only subset of them; optionally another app's read-only verbs.
  defp grants(%{"grants" => grants} = service) do
    with {:ok, execution} <- grant_list(grants, true),
         {:ok, read_only} <- grant_list(Map.get(service, "read_only_grants"), false),
         {:ok, context} <- grant_list(Map.get(service, "context_grants"), false),
         {:ok, worker} <- grant_list(Map.get(service, "worker_context_grants", :absent), :worker),
         true <- Enum.all?(worker, &(&1 in context and &1 in @worker_grants)),
         [app] <- execution |> Enum.map(&grant_app/1) |> Enum.uniq(),
         true <- Enum.all?(read_only, &(&1 in execution)),
         true <- context_ok?(context, app) do
      {:ok, %{app: app, grants: execution, read_only: read_only, context: context, worker: worker}}
    else
      _ -> {:error, :invalid_policy}
    end
  end

  defp grants(_), do: {:error, :invalid_policy}

  defp context_ok?([], _app), do: true

  defp context_ok?(context, app) do
    case context |> Enum.map(&grant_app/1) |> Enum.uniq() do
      [other] -> other != app
      _ -> false
    end
  end

  defp grant_list(:absent, :worker), do: {:ok, []}
  defp grant_list(nil, false), do: {:ok, []}

  defp grant_list(list, _required) when is_list(list) and list != [] and length(list) <= 16 do
    if Enum.all?(list, &(is_binary(&1) and Regex.match?(@grant, &1) and String.contains?(&1, "."))) and
         length(Enum.uniq(list)) == length(list),
       do: {:ok, list},
       else: {:error, :invalid_policy}
  end

  defp grant_list(_, _), do: {:error, :invalid_policy}

  @doc "The app a grant belongs to: `<app>.<verb>@<n>`."
  @spec grant_app(String.t()) :: String.t()
  def grant_app(grant), do: grant |> String.split(".", parts: 2) |> hd()

  defp connect(%{"origin" => origin, "issuer" => issuer}) when is_binary(origin) and is_binary(issuer) do
    if Regex.match?(@origin, origin) and Regex.match?(@origin, issuer),
      do: {:ok, origin, issuer},
      else: {:error, :invalid_policy}
  end

  defp connect(_), do: {:error, :invalid_policy}
end
