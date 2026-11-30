# AGENTS.md

Personal OpenCode configuration repo: MCP servers, agent presets, cross-platform installer, model-refresh scripts.

## Repo map

- `opencode.json` — main V2 config: `mcp.servers`, `plugins`, `provider` (SovereignEG). No `agent`/`agents` block, no `lsp`.
- `oh-my-opencode-slim.json` — agent model presets (`opencode`, `openai`, `poe`, `opencode-go`, `nvidia`, `sovereigneg`); switch via top-level `"preset"`.
- `install.sh` / `install.ps1` — deploy configs to global config dir, install CLI/Desktop.
- `scripts/refresh-{opencode,nvidia,sovereigneg}/` — deterministic model pickers + `node:test` suites + `*-model-roles.json` weight profiles.
- `.github/workflows/refresh-models.yml` — weekly cron (Mon 04:17 UTC) runs all three pickers, opens auto-merged PR.

## V2 config quirks (do not revert to V1 shape)

- MCP lives under `mcp.servers`, not bare `mcp`.
- Enable/disable uses `"disabled": true/false`. There is no `enabled` flag; a server is on unless `disabled: true`.
- Plugins key is plural `plugins`.
- Secrets stay as `{env:GITHUB_PAT}` / `{env:SOVEREIGNEG_API_KEY}` placeholders in JSON; installers export them to shell rc / user env, never bake them in.

## Commands

Tests (run focused, not the whole suite):

```bash
node --test scripts/refresh-opencode/refresh-opencode-models.test.mjs
node --test scripts/refresh-nvidia/refresh-nvidia-models.test.mjs
node --test scripts/refresh-sovereigneg/refresh-sovereigneg-models.test.mjs
bash tests/test_install_sh_flags.sh
bash tests/test_install_ps1_syntax.sh
```

Model refresh (dry-run first; `--check` exits 1 if changes would be made):

```bash
node scripts/refresh-opencode/refresh-opencode-models.mjs --dry-run
NVIDIA_API_KEY=... node scripts/refresh-nvidia/refresh-nvidia-models.mjs --dry-run
SOVEREIGNEG_API_KEY=... node scripts/refresh-sovereigneg/refresh-sovereigneg-models.mjs --dry-run
```

Installer (non-interactive defaults to Terminal; `--source-only` lets tests source `install.sh` without running it):

```bash
./install.sh --help
./install.sh --terminal --non-interactive
```

Post-install verify: `opencode service restart && opencode mcp list`.

## Constraints

- Node >= 20 required (scripts use global `fetch` + `node:test`); CI pins Node 24.
- NVIDIA picker needs `NVIDIA_API_KEY`; SovereignEG picker needs `SOVEREIGNEG_API_KEY`. Without them catalog fetches fail 401/403; those CI steps are `continue-on-error: true`.
- `.gitignore` ignores `*.bak.*` — installer backups must never be committed.
- `install.sh` backs up existing configs to `.bak.<timestamp>` before overwriting.
- `xcodebuild`, `mobile`, `ios-simulator` overlap on Apple automation; default keeps `xcodebuild` + `mobile` enabled and `ios-simulator` disabled. Enable `ios-simulator` only if its controls are needed.
- Figma MCP needs the Figma Desktop MCP server on `http://127.0.0.1:3845/mcp`.
- `opencode-mem` plugin: free `opencode/*` models can't run from background processes, so `autoCaptureEnabled` defaults false; store API keys as `env://...` not plaintext.
- Config deploy paths: macOS/Linux `~/.config/opencode/`, Windows `%APPDATA%\opencode\`.

## Editing guidance

- When changing MCP servers, edit `opencode.json` → `mcp.servers`; keep `"disabled": true` for off-by-default servers.
- When adding a preset, follow existing structure in `oh-my-opencode-slim.json` → `presets` (orchestrator, oracle, explorer, designer, fixer).
- Refresh scripts are deterministic (no LLM). Weight profiles live in `*-model-roles.json`; tune there, not in the picker.
- Tests use `node:test`; run the specific file touched. Don't run the full suite unless asked.