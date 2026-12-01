# ADR 0102: Verified command execution on by default in the apps

Status: Accepted. Implemented in this slice; verified by unit tests only (no live OS probe in CI).

Builds on [ADR 0100](0100-os-sandbox-executor-and-exact-approvals.md) and [ADR 0059](0059-native-workspace-folder-authority.md).
Touches `COD-004` in [PRD-SF-1.0](../product/prd-session-first-coding-discord.md).

## Context

ADR 0100 built a per-OS sandbox executor (macOS Seatbelt, Linux bubblewrap) with two containment probes, but no entry
point passed it to `createAgentHost`. `run_command` therefore stayed refused in every build, including releases.

## Decision

1. `AgentHostOptions.commandSandbox` accepts an executor or `'probe'`. The Desktop and Bridge entry points
   (`apps/desktop/src/agentsIpc.ts`, `apps/cli/src/start.ts`, `apps/cli/src/gateway.ts`) pass `'probe'`.
   Desktop smoke tests do not.
2. With `'probe'` the host runs `probeCommandSandbox` in the background after the host lock. Startup never waits for it.
   Until the probe settles, `commandSandboxStatus()` reports `supported: false` with the reason
   "The command sandbox check is still running", and `run_command` stays refused.
3. A failed or rejected probe keeps commands refused with the probe's reason. There is no plain-shell fallback.
4. `EXTALIA_COMMAND_SANDBOX=off` disables the probe. `EXTALIA_COMMAND_SANDBOX=verified` still opts in for hosts
   created without the option. Hosts created by library callers and tests without either keep ADR 0100's default
   (refused).
5. When the sandbox is verified, the Native system prompt states its real limits: writes only inside the project
   folders, no network by default (so `git push`, `git fetch` and package installs fail unless the user approves a
   network call, see 8), no reads of credential folders. When it is not verified, the prompt keeps the existing
   "unavailable" sentence.
6. Windows has no sandbox. Commands stay refused there.
7. The Execution safety panel has a "Terminal commands" switch backed by `AgentHostApi.setCommandsEnabled`. It is
   stored as `commands.enabled` in the host config, absent meaning on, and `commandSandboxStatus()` reports
   `supported: false` with a reason while it is off. The host reads it for each prompt, so it applies to the
   next prompt without a restart and never restarts the probe. It is not a workspace boundary change, so it does
   not invalidate learning or revoke approvals. The method needs the Bridge `admin` scope.
8. Per-command network. `run_command` takes an optional `network: true`. Every such call is `risk: high` and must be
   approved on its own: the runtime loop asks even where the workspace allows commands (`ToolDefinition.requiresApproval`),
   and "allow for this session" is never recorded for it. Only that one command runs with outbound network
   (Seatbelt omits `(deny network-outbound)`, bubblewrap omits `--unshare-net`); inbound stays denied, writes stay
   inside the project and credential folders stay unreadable. A call that asks for network when the executor does not
   report `networkOnRequest` is refused before any approval prompt. Integration gates never get network.

## Unchanged

The workspace `commands` permission (`allow` or `ask`), plan mode, per-session `ask` mode, exact-action approvals,
timeouts, process-group termination and credential scrubbing all still apply. This ADR only makes the verified
executor available. It does not approve any command.

## Not decided here

- A live check that an approved network command really reaches the network. The profile and argument builders are
  unit-tested, but both containment probes still run with the default deny-network profile.
- The remaining `COD-004` items: resource limits and a measured process-tree fencing review.

## Verification

`packages/host/test/commandSandboxHost.test.ts` covers the default refusal, an injected executor, the `off` switch
and the pending-then-settled probe. `packages/runtime/test/commandPrompt.test.ts` covers the prompt text.
`packages/runtime/test/requiresApproval.test.ts` covers the always-ask rule and the missing session grant, and
`packages/host/test/commandSandbox.test.ts` covers the network profile, the bubblewrap arguments, the precheck refusal
and the spawn option.
An end-to-end check on a real macOS or Linux host is still to be recorded in the PRD tracker.
