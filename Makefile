.PHONY: release
release: ## Deploy Symphony's runner: fast-forward release to main once checks passed and no run is in flight
	@python3 scripts/release.py $(ARGS)
