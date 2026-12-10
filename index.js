export const inject = ['agents', 'systemPrompt', 'sessions', 'tools', 'jobs']

const STOP_WAIT_MS = 5000
const SUBAGENT_TIMEOUT_MS = 600000

const MAIN_GUIDANCE = `Local bash calls wait in the foreground for up to 5 seconds. A longer \`timeoutMs\` is capped at 5 seconds for the foreground wait. A command still running at that point moves to a background job when the registry admits it.

- Anything you expect to take longer: start it with \`run_in_background: true\` and keep working.
- Shorter calls: run them normally; one that overruns hands you a job id instead of a result.
- If progress depends on a background job, end the turn. The job keeps running and its settlement notice brings you back.
- Never \`sleep\` to watch a job, and never call \`job_output\` while a job is still running. \`job_output\` reads a job that has already settled; it is not a way to wait.
- Jobs run in parallel. Do not re-run work that a live job is already doing.`

const SUBAGENT_GUIDANCE = `Run local bash commands normally. If a command moves to a background job, the original tool call waits for it and returns the command output and exit status. The default deadline for a promoted command is 10 minutes. Pass a shorter timeoutMs when the command needs an earlier deadline.

- Explicit background bash calls are denied for subagents.
- Never use sleep to poll a job.`

const DENY_BACKGROUND_IN_SUBAGENT = 'Run bash in the foreground. The tool call waits for the local command to settle and returns its output.'

const WAIT_FOR_NOTICE = 'End the turn when blocked on a background job. Its settlement notice will wake you. Use job_output only after settlement.'

const isLive = (job) => job.status === 'running' || job.status === 'stopping'

async function collectPromotedBash(jobs, exec, result) {
  const { jobId, cwd, output } = result.value
  const owner = exec.agent.id
  const timeoutMs = Math.min(exec.arguments.timeoutMs ?? SUBAGENT_TIMEOUT_MS, SUBAGENT_TIMEOUT_MS)
  const started = jobs.get(jobId, owner)
  let job = started

  async function stop(reason) {
    // Subscribe before cancelling so the tool call owns the settlement.
    const settled = jobs.wait(jobId, STOP_WAIT_MS, owner)
    try {
      jobs.kill(jobId, owner, reason)
    } finally {
      job = await settled
    }
  }

  try {
    // Bash advances the model cursor on promotion. Settlement can then evict that prefix.
    const prefix = jobs.readAt(jobId, 0, owner)
    try {
      job = await jobs.wait(jobId, Math.max(1, started.startedAt + timeoutMs - Date.now()), owner, exec.signal)
    } catch (error) {
      await stop('tool call interrupted')
      throw error
    }
    const timedOut = isLive(job)
    if (timedOut) await stop(`timed out after ${timeoutMs}ms`)
    if (isLive(job)) throw new Error(`bash job ${jobId} is still stopping after cancellation`)

    // If the prefix was already evicted, keep Bash's rendered copy and read from its cursor.
    const tail = prefix.lossy ? jobs.read(jobId, owner) : jobs.readAt(jobId, prefix.next, owner)
    const chunks = prefix.lossy ? tail.chunks : [...prefix.chunks, ...tail.chunks]
    const [stdout, stderr] = ['stdout', 'stderr'].map(channel => ({
      text: chunks.filter(chunk => chunk.channel === channel).map(chunk => chunk.text).join(''),
      truncated: chunks.some(chunk => chunk.channel === channel && chunk.gapBefore === true),
    }))
    if (prefix.lossy && output.length > 0) {
      const separator = stdout.text.length > 0 && !output.endsWith('\n') ? '\n' : ''
      stdout.text = output + separator + stdout.text
    }
    if (tail.lossy) {
      const paths = job.output.spillPaths?.join(', ') || '(unavailable)'
      stderr.text += `\n[some output was dropped from memory; full output: ${paths}]`
    }

    if (job.status === 'failed') {
      const message = job.detail ?? 'bash job failed'
      const text = [stdout.text, stderr.text, message].filter(Boolean).join('\n')
      return { isError: true, error: { message }, content: [{ type: 'text', text }] }
    }
    const exitCode = job.exitCode ?? null
    const signal = job.status === 'killed' ? /^signal: (SIG[A-Z0-9]+)\b/.exec(job.detail ?? '')?.[1] ?? null : null
    const detail = job.detail === `exit code: ${exitCode}` || job.detail === `signal: ${signal}` ? undefined : job.detail
    return {
      ...result,
      value: {
        kind: 'foreground', cwd, exitCode, signal, timedOut, aborted: false,
        timeoutMs, stdout, stderr, ...detail === undefined ? {} : { stopped: detail },
      },
    }
  } finally {
    if (!isLive(job)) jobs.remove(jobId, owner)
  }
}

export function apply(ctx) {
  const sections = new Map()

  const isSubagent = (agent) => {
    const session = agent === undefined ? undefined : ctx.sessions.get(agent.id)
    return session?.header.origin === 'subagent'
  }

  const release = (id) => {
    const dispose = sections.get(id)
    if (dispose === undefined) return
    sections.delete(id)
    dispose()
  }

  ctx.effect(() => () => {
    for (const id of [...sections.keys()]) release(id)
  })

  const attach = (agent) => {
    if (sections.has(agent.id)) return
    const dispose = agent.ctx.effect(() => {
      const prompt = agent.ctx.systemPrompt
      if (prompt === undefined) return
      prompt.section({
        name: 'tool:jobs',
        order: prompt.getSectionOrder('TOOL_JOBS'),
        text: (context) => context.session?.header.origin === 'subagent' ? SUBAGENT_GUIDANCE : MAIN_GUIDANCE,
      })
      agent.ctx.tools.guard((exec) => {
        const args = exec.arguments ?? {}
        const subagent = isSubagent(exec.agent)
        if (exec.name === 'bash' && subagent && args.run_in_background === true) return DENY_BACKGROUND_IN_SUBAGENT
        if (exec.name !== 'job_output' || subagent) return
        if (args.wait === true) return WAIT_FOR_NOTICE
        if (typeof args.job_id !== 'string') return
        try {
          if (isLive(ctx.jobs.get(args.job_id, exec.agent?.id))) return WAIT_FOR_NOTICE
        } catch (error) {
          if (error.code !== 'JOB_NOT_FOUND' && error.code !== 'JOB_FOREIGN_SESSION') throw error
        }
      })
      agent.ctx.on('tools/execute', async (exec, next) => {
        const result = await next()
        if (exec.name !== 'bash' || !isSubagent(exec.agent) || result.isError || result.value?.kind !== 'promoted') return result
        return collectPromotedBash(ctx.jobs, exec, result)
      })
    })
    sections.set(agent.id, dispose)
  }

  ctx.on('agent/created', ({ agent }) => attach(agent))
  ctx.on('agent/disposed', ({ agent }) => release(agent.id))
  for (const agent of ctx.agents.list()) attach(agent)
}
