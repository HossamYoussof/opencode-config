## SDLC Operating Model
Follow `using-agent-skills` for any non-trivial change across any stack (backend, frontend, mobile, desktop). Do not skip gates.

1. **DEFINE (`orchestrator`)**: If the request is vague, use `interview-me` or `idea-refine`. Write `SPEC.md` with `spec-driven-development`. If `CONSTRAINTS.md` is missing, run `constraint-driven-development`. Get user approval of the spec before planning.
2. **PLAN (`orchestrator` + `explorer` + `oracle`)**: Ask `explorer` to map affected code (`context-engineering`) and verify official framework/SDK docs (`source-driven-development`). Use `planning-and-task-breakdown` → `tasks/plan.md` with acceptance criteria. Design API/module/IPC contracts with `api-and-interface-design` and send architectural decisions to `oracle`.
3. **BUILD (`fixer` / `designer`)**: Send ONE task at a time to `fixer` (backend, APIs, CLI, native/mobile/desktop logic) or `designer` (UI/UX, layout, styling), using `incremental-implementation` + `test-driven-development`. One atomic commit per task (`git-workflow-and-versioning`).
4. **VERIFY (`fixer` / `designer`)**: Run the stack's test/build suite (plus `browser-testing-with-devtools` for web). On failure, `fixer` uses `debugging-and-error-recovery`. No task is done without test output as evidence.
5. **REVIEW (`oracle` + `designer`)**: `oracle` runs `code-review-and-quality`, `code-simplification`, `performance-optimization`, and `doubt-driven-development` (plus `security-and-hardening` if auth/input/secrets are touched, and `deprecation-and-migration` for breaking changes). `designer` runs `accessibility-engineering` for UI.
6. **SHIP (`fixer`)**: Handle CI (`ci-cd-and-automation`), logs/metrics (`observability-and-instrumentation`), and the rollout plan (`shipping-and-launch`). Verify `definition-of-done.md` before declaring done.

Rules: specialists never delegate to each other (only you delegate). "Seems right" is never evidence. Pause and ask on risky or irreversible steps.
