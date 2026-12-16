defmodule SymphonyElixir.Sesh.WorkerBoundary do
  @moduledoc """
  Fail-closed boundary between Sesh orchestration and worker execution.
  The inherited local/SSH runner is not an isolated runtime. No flag, ticket
  field, or model output may authorize Sesh execution through that runner.
  """
  @spec authorize(term(), term()) :: :ok | {:error, :isolated_worker_not_connected}
  def authorize("sesh", _issue), do: {:error, :isolated_worker_not_connected}
  def authorize(_, %{identifier: "SESH-" <> _}), do: {:error, :isolated_worker_not_connected}

  def authorize(_, %{native_ref: %{"ready_revision" => _, "text_hash" => _}}),
    do: {:error, :isolated_worker_not_connected}

  def authorize(_, _), do: :ok
end
