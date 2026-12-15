# Bash job policy

Main agents and subagents share the same foreground wait limit (`bash-sandbox.maxTimeoutMs`, 5000 ms by default). A larger explicit timeout cannot extend it. This window excludes approval and cleanup overhead.

- Use `run_in_background: true` to get a job id immediately. Local foreground commands move to background jobs at the deadline when admitted; otherwise they may time out. Remote environments may not promote commands.
- The policy rejects `job_output(wait: true)`, reads of active jobs and `wait_agent` while the caller owns live Bash jobs. It discourages polling without parsing shell commands.
- Continue independent work or end the turn and wait to be woken; the prompt asks the model not to make unnecessary checks just to wait for a result. A non-waking inbox entry keeps idle subagents resident until native job notifications wake them. The entry is removed before the next step or when the last job settles without a notice.
- Leave the default `tool-jobs` wakeup delivery enabled. Explicit stops, errors, plugin unload and host shutdown can still end a child activation.
