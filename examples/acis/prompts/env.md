- Outer root: {{outer}} (Java reference aCis_gameserver/ and aCis_datapack/; read-only, never commit there). Go repo: {{root}}. Rules: {{outer}}/CLAUDE.md; scoped guides in {{root}}/docs/agents/.
- Path map (Go paths relative to the worktree root):
  * script engine: internal/gameserver/script/ (handle ops *_ops.go, registry.go, hooks.go); content packages: internal/gameserver/script/{quest/qNNN,ai/<family>,ai/boss/<name>,maker,feature,teleport,siegablehall}; catalogs: internal/gameserver/script/catalog/*.go.
  * census and apimap: internal/testsupport/scriptfp/{census.golden,apimap.txt}; scenario runner: internal/testsupport/scenario/.
  * behavior tests: tests/<domain>/; scenarios: tests/ai/testdata/scenarios/, tests/quest/testdata/scenarios/; harness: internal/gameservertest/.
  * Java: {{java}}/ (find a class with `rg --files {{java}} -g '<Class>.java'`). Datapack: {{datapack}}/; worktrees reach it through {{worktrees}}/aCis_datapack.
- Batched lookups: python3 {{tools}}/look.py <spec>... (from the worktree, or --root <worktree>): FILE:A-B | go:PATH:Name,Type.Method | gotest:PATH:TestName | java:FILE:method | rg:PATH:PATTERN | rgl:PATH:PATTERN. Family issues: python3 {{tools}}/issue_slice.py <n> --pr <k> instead of reading 20k-character bodies.
- Go navigation: the gopls CLI from the worktree ROOT (`gopls definition|references|implementation|call_hierarchy <file>:<line>:<col>`); not the LSP tool on worktree files.
- Tests and lint ALWAYS go through {{worktrees}}/.tools/acis-heavy, -timeout 12m: `{{worktrees}}/.tools/acis-heavy rtk go -C <worktree> test -race -count=1 -timeout 12m <pkgs> -run '<tests>'`; `cd <worktree> && golangci-lint fmt --diff && {{worktrees}}/.tools/acis-heavy golangci-lint run <touched package dirs>`. Shared MariaDB acis-test-mariadb on 127.0.0.1:3307.
- The EnterWorld burst order (internal/gameserver/network/character_flow.go) is client-visible: place each new packet where Java sends it, with an order test.
- Follow-up issues go to the open milestone that owns the mechanism.
