defmodule SymphonyElixir.Sesh.WorkerBoundaryTest do
  use ExUnit.Case, async: true
  alias SymphonyElixir.Sesh.WorkerBoundary
  alias SymphonyElixir.Tracker.Issue

  test "Sesh dispatch remains denied even if a ticket is marked dispatchable" do
    assert {:error, :isolated_worker_not_connected} = WorkerBoundary.authorize("sesh", %Issue{dispatchable: true})
  end

  test "a tracker reload cannot route an existing Sesh issue through the legacy runner" do
    assert {:error, :isolated_worker_not_connected} = WorkerBoundary.authorize("linear", %Issue{identifier: "SESH-30"})

    assert {:error, :isolated_worker_not_connected} =
             WorkerBoundary.authorize("linear", %Issue{native_ref: %{"ready_revision" => 1, "text_hash" => "hash"}})
  end

  test "non-Sesh trackers retain the inherited behavior" do
    assert :ok = WorkerBoundary.authorize("linear", %Issue{identifier: "ENG-30"})
  end
end
