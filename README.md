# Symphony

Symphony turns project work into isolated, autonomous implementation runs, allowing teams to manage
work instead of supervising coding agents.

Sesh dispatch checks its trusted validator before claiming work. Admitted workers can use
[scoped Ariadne reads](docs/contracts/agent-context-tools.md) through the broker when the
initiating user and service have access. A signed repository read grant can include eight additional
analyses at the approved commit. File write permissions stay fixed. See the [worker boundary](deploy/WORKER_BOUNDARY.md).

The deployed read-only run viewer supports shared history (the default) or
per-initiator history with app admin review. See the [run visibility settings](deploy/README.md#the-run-viewer).

[Read-only Fight reports](docs/contracts/report-runs.md) start from the configured owner's ready Sesh ticket,
without Hades admission. They read pinned repository source and post a checked report to that ticket;
code-changing runs still require Hades admission.

The [historical evidence panel](docs/contracts/authority-evidence.md) identifies
Sesh owner-ready reports separately from Hades-backed runs and records whether
Sesh accepted their report, without displaying report text or creating new authority.

[![Symphony demo video preview](.github/media/symphony-demo-poster.jpg)](https://player.vimeo.com/video/1186371009?h=5626e4b899)

_In this [demo video](https://player.vimeo.com/video/1186371009?h=5626e4b899), Symphony monitors a Linear board for work and spawns agents to handle the tasks. The agents complete the tasks and provide proof of work: CI status, PR review feedback, complexity analysis, and walkthrough videos. When accepted, the agents land the PR safely. Engineers do not need to supervise Codex; they can manage the work at a higher level._

> [!WARNING]
> Symphony is a low-key engineering preview for testing in trusted environments.

## Running Symphony

### Requirements

Symphony works best in codebases that have adopted
[harness engineering](https://openai.com/index/harness-engineering/). Symphony is the next step --
moving from managing coding agents to managing work that needs to get done.

### Option 1. Make your own

Tell your favorite coding agent to build Symphony in a programming language of your choice:

> Implement Symphony according to the following spec:
> https://github.com/openai/symphony/blob/main/SPEC.md

### Option 2. Use our experimental reference implementation

Check out [elixir/README.md](elixir/README.md) for instructions on how to set up your environment
and run the Elixir-based Symphony implementation. You can also ask your favorite coding agent to
help with the setup:

> Set up Symphony for my repository based on
> https://github.com/openai/symphony/blob/main/elixir/README.md

---

## License

This project is licensed under the [Apache License 2.0](LICENSE).
