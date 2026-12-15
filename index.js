import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const inject = ['agents', 'systemPrompt', 'tools', 'jobs', 'shell']

const WAIT_FOR_NOTICE = 'Do not block or poll. Continue independent work, or end the turn and let the job settlement wake you.'
const live = job => job.status === 'running' || job.status === 'stopping'
const hasBash = (jobs, id) => jobs.list(id).some(job => job.owner === id && job.kind === 'bash' && live(job))

function guard(jobs, id, { name, arguments: args = {} }) {
  if (name === 'wait_agent' && hasBash(jobs, id)) return WAIT_FOR_NOTICE
  if (name !== 'job_output') return
  if (args.wait === true) return WAIT_FOR_NOTICE
  if (typeof args.job_id !== 'string') return
  try {
    if (live(jobs.get(args.job_id, id))) return WAIT_FOR_NOTICE
  } catch (error) {
    if (error.code !== 'JOB_NOT_FOUND' && error.code !== 'JOB_FOREIGN_SESSION') throw error
  }
}

function keepChildResident(agent, jobs) {
  let marker
  let cancelled = false
  function release() {
    if (!marker) return
    const { id } = marker
    marker = undefined
    agent.inbox.remove(id)
  }

  const offTurn = agent.ctx.on('session/event', (session, event) => {
    if (session !== agent.session || event.type !== 'turn/end') return
    cancelled = ['aborted', 'error'].includes(event.data.reason.kind)
  })
  const offStatus = agent.ctx.on('agent/status', ({ status }) => {
    if (status === 'running') return release()
    if (cancelled || marker || !hasBash(jobs, agent.id)) return
    // An idle child with an empty inbox is disposed. Park non-waking context
    // only after the driver stops; remove it before the next step claims it.
    marker = createUserMessage({
      source: { kind: 'jobs-policy', form: 'notice', summary: 'Background bash pending' },
      content: [{ type: 'text', text: WAIT_FOR_NOTICE }],
    })
    agent.inject(marker)
  })
  const offJobs = jobs.events.subscribe({ owner: agent.id }, event => {
    if (!marker || event.type !== 'settled' || event.job.owner !== agent.id) return
    // Native job notices wake the owner synchronously. A model-initiated
    // cancellation suppresses its notice, so release even without a wake.
    queueMicrotask(() => {
      if (marker && !hasBash(jobs, agent.id)) release()
    })
  })
  return () => {
    offJobs()
    offStatus()
    offTurn()
    release()
  }
}

export function apply(ctx) {
  const attached = new Map()
  function attach(agent) {
    if (attached.has(agent)) return
    const dispose = agent.ctx.effect(() => {
      const prompt = agent.ctx.systemPrompt
      const offPrompt = prompt.section({
        name: 'tool:jobs',
        order: prompt.getSectionOrder('TOOL_JOBS'),
        text: () => {
          const { timeoutMs } = ctx.shell.resolve({ command: ':' })
          return `All agents, including subagents: a bash call waits in the foreground for at most ${timeoutMs} ms. Local commands still running then move to a background job and return a job id instead of timing out. Use run_in_background: true to get a job id immediately. A larger timeoutMs cannot extend the window.

You are woken when a job settles, including in a subagent. Do not make unnecessary checks just to wait for a result; with no other work, end the turn and wait to be woken. Read job_output only after settlement if the notice lacks output. Never poll by sleeping, listing, reading or waiting, and never restart a live command.`
        },
      })
      const offGuard = agent.ctx.tools.guard(exec => guard(ctx.jobs, agent.id, exec))
      const offChild = agent.session.header.origin === 'subagent' ? keepChildResident(agent, ctx.jobs) : undefined
      return () => {
        attached.delete(agent)
        offChild?.()
        offGuard()
        offPrompt()
      }
    })
    attached.set(agent, dispose)
  }
  ctx.effect(() => () => {
    for (const dispose of [...attached.values()]) dispose()
  })
  ctx.on('agent/created', ({ agent }) => attach(agent))
  for (const agent of ctx.agents.list()) attach(agent)
}
