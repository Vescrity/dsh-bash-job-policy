# Bash job policy

## Main agent

Local `bash` waits up to five seconds in the foreground, even if `timeoutMs` is longer. Once admitted to the job registry, a command still running at its foreground deadline moves to the background. Use `run_in_background: true` to start a long command in the background immediately. Completion delivers a notice and wakes the agent when idle.

The policy rejects `job_output(wait: true)` and reads of active jobs. Continue independent work and end the turn when progress depends on a background job. Read the result after the completion notice.

## Subagents

When a local `bash` command moves to the background, the original tool call waits and returns the command output and exit status. The default deadline for a promoted command is ten minutes from its start. Use `timeoutMs` for a shorter deadline. A timeout or cancellation requests that the command stop. Subagents cannot set `run_in_background: true`.

Remote execution environments, `pwsh`, and persistent terminals use their own timeout mechanisms.
