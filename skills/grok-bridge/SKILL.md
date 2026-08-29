---
name: grok-bridge
description: Delegate any substantial local task to Grok Build as one durable logical job, in a repository or a non-repository workspace, and retrieve its genuine final result across turn, token, context, and caller-session boundaries. Use when the user asks for Grok/Grok Build, an independent builder/tester/reviewer/researcher, or Grok to finish work end to end. Do not use for trivial or unrelated requests.
---

# Grok Bridge

Use Grok as the worker and keep the delegating Codex session responsible for final review.

## Durable workflow

1. Tell the user that Grok is being invoked. Run `grok_doctor` if readiness is unknown or setup failed.
2. Select a safe, explicit absolute `cwd`:
   - For repository work, use the repository or intended worktree.
   - For a task without a repository, use its workspace or a dedicated task directory.
   - Never use a filesystem root, home directory, or guessed path.
3. Use `grok_start` for every substantial task that must finish, including research or review. Set `access: read_only` for work that must not edit; use `access: workspace` only when edits or stateful commands are part of the task. Reserve `grok_consult` for quick synchronous advice whose loss on a caller disconnect is acceptable.
4. Keep `effort: xhigh` unless the user asks otherwise. Give Grok the complete scope, constraints, acceptance criteria, expected artifacts, and checks. Choose a role that matches the task.
5. Poll the returned `jobId` with `grok_poll` until the logical job is terminal:
   - `queued`, `running`, and `continuing` are non-terminal. Continue polling.
   - `completed` means Grok emitted a genuine normal final result.
   - `blocked`, `failed`, `timed_out`, `cancelled`, and `orphaned` require inspecting the persisted reason and attempt evidence.
   - Token usage, a log tail, an intermediate report, max-turn output, or caller context compaction is never completion.
6. If Codex context is compacted or another Codex session takes over, call `grok_list`, identify the existing job by exact `cwd`, session, and creation time, and resume polling it. Do not start a duplicate while it is active. Use `grok_export_session` only when the transcript is needed for diagnosis.
7. Read the final `grok_poll.result`, inspect the actual artifacts or diff, and independently run proportionate checks. Treat Grok's claims as evidence, not authority.
8. If review finds a concrete defect, start one corrective logical job with the completed job's `sessionId` as `resume_session_id`, provide the exact failing evidence, poll it to a final result, and review again. Keep this bounded; repeated identical failures are a blocker, not permission for an infinite loop.

The bridge automatically persists attempts, streams progress, resumes the same Grok session after recoverable turn/token/context boundaries, and stops repeated no-progress runs. Do not manually emulate that loop in a console.

## Plugin availability

- Use the Grok Bridge tools exposed to the current session. Do not construct or search for a cached `SKILL.md` or MCP server path; installation layouts are intentionally not stable interfaces.
- If the skill is visible but the `grok_*` tools are absent, the session predates the installed or updated plugin. Confirm the plugin is enabled, then continue in a new Codex session. Do not substitute direct Grok CLI calls or a manually launched MCP server.
- A failed Grok call is not evidence that the plugin is missing. Inspect its returned or persisted reason, correct a demonstrated compatibility/setup problem, and retry only when the failure is recoverable.

## Boundaries

- Never let Grok and another writer edit the same files concurrently. Serialize writers or use an isolated directory prepared outside the bridge.
- Preserve unrelated changes. Do not send secrets, tokens, or credentials.
- Do not ask Grok to commit, push, publish, deploy, create pull requests, or perform broad deletion. Handle any separately authorized external action in the primary session.
- If authentication is missing, report that `grok login --oauth` must complete; do not claim Grok ran.
- Report what Grok finished, what Codex independently verified, and any remaining uncertainty.
