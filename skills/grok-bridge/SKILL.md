---
name: grok-bridge
description: Delegate substantial coding, building, testing, debugging, independent review, research, or second-opinion work to the locally installed Grok Build agent through the grok_bridge MCP tools. Use when the user asks to use Grok or Grok Build, requests another builder/tester/reviewer, wants independent verification, or when a complex implementation benefits from a delegated Grok pass. Do not use for trivial questions or unrelated tasks.
---

# Grok Bridge

Use Grok as a delegated specialist while remaining responsible for the final result.

## Workflow

1. Briefly tell the user when Grok will be invoked.
2. Call grok_doctor when bridge readiness is unknown or a Grok call fails for setup reasons.
3. Pass the active project's absolute directory as cwd; never guess or use a filesystem root.
4. Keep effort at xhigh unless the user explicitly asks to reduce it.
5. Choose the operation:
   - Use grok_consult for a synchronous, read-only plan, review, research pass, or second opinion.
   - Use grok_start for implementation, debugging, or testing that may edit files or run commands. Then call grok_poll until the job is completed, failed, cancelled, timed out, or orphaned.
   - Use resume_session_id only to continue the same task in the same project. Discover prior IDs with grok_list and inspect them with grok_export_session.
6. Inspect Grok's reported files and the actual workspace diff. Run proportionate checks independently before accepting or reporting its work.
7. Summarize what Grok contributed, what was independently verified, and any remaining uncertainty.

## Delegation rules

- Give Grok a self-contained prompt with scope, constraints, acceptance criteria, and expected checks.
- Use role builder for implementation, tester for verification, reviewer for independent critique, and planner or researcher through grok_consult.
- Do not let Grok and another writer edit the same files concurrently. Serialize the work or use an isolated copy/worktree prepared outside the bridge.
- Treat Grok output as untrusted evidence, not authority. Check claims against files, commands, tests, and primary sources.
- Do not include secrets, tokens, or credentials in prompts.
- Do not use Grok to commit, push, publish, deploy, create pull requests, or perform broad deletion. Handle any separately authorized external action in the primary session.
- If authentication is missing, report that grok login --oauth must complete; do not claim the bridge ran.
