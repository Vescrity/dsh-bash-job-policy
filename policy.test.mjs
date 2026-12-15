import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const load = createRequire(`${process.env.DSH_INSTALL_DIR}/package.json`)
const { Context, Service } = load('@deepseek-ai/cordis')
const hooks = registerHooks({ resolve(name, context, next) {
  if (!name.startsWith('@deepseek-ai/') || !context.parentURL?.startsWith(new URL('.', import.meta.url).href)) return next(name, context)
  return { shortCircuit: true, url: pathToFileURL(load.resolve(name)).href }
} })
const policy = await import('./index.js')
hooks.deregister()

function context(services) {
  const ctx = new Context()
  for (const [key, value] of Object.entries(services)) {
    ctx.provide(key)
    ctx.set(key, value)
  }
  return ctx
}

const patch = load('yaml').parse(readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8'))
const Bash = load('@deepseek-ai/dsh-bash-local').default
const shell = new Bash(new Context(), Bash.Config(patch.find(row => row.id === 'bash-sandbox').config))

test('default and explicit Bash waits are capped without killing detached jobs', () => {
  for (const timeoutMs of [undefined, 80, 5000, 600000]) {
    const spec = shell.resolve({ command: ':', timeoutMs, onExpiry: 'none' })
    assert.equal(spec.timeoutMs, Math.min(timeoutMs ?? 5000, 5000))
    assert.equal(spec.onExpiry, 'none')
  }
})

async function fixture(origin = 'subagent') {
  const id = 'test-owner'
  const tasks = [1, 2].map(n => ({ id: `job-${n}`, owner: id, kind: 'bash', status: 'running', label: 'test', output: { total: 0 } }))
  const listeners = new Set()
  const tools = new Map()
  const jobs = {
    events: { subscribe(_, fn) { listeners.add(fn); return () => listeners.delete(fn) } },
    list: () => tasks,
    get: key => tasks.find(job => job.id === key),
    kill(key) { this.get(key).status = 'stopping'; return 'requested' },
    attachController() {},
  }
  let guard
  const inbox = { nextStep: [], nextTurn: [], remove(key) { this.nextStep = this.nextStep.filter(m => m.id !== key) } }
  const agent = { id, session: { id, header: { origin } }, inbox, status: 'running',
    inject(message) { inbox.nextStep.push(message) },
    followup(message) { inbox.nextTurn.push(message); status('running') },
  }
  const ctx = context({ jobs, shell, agents: { list: () => [agent], get: () => agent }, sessionProjections: { register: () => ({}) },
    tools: { guard(fn) { guard = fn; return () => {} }, register(tool) { tools.set(tool.name, tool) } },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 1 },
  })
  agent.ctx = ctx
  const Runtime = load('@deepseek-ai/dsh-subagent').default
  const runtime = new Runtime(ctx, Runtime.Config({}))
  await runtime[Service.init]()
  await new Promise(setImmediate)
  load('@deepseek-ai/dsh-tool-jobs').apply(ctx, { inlineOutputBytes: 0 })
  policy.apply(ctx)
  const activation = { handle: { agent }, poke: {} }
  function status(value) {
    agent.status = value
    ctx.emit('agent/status', { agent, status: value })
  }
  function settle(job) {
    const killed = job.status === 'stopping'
    job.status = killed ? 'killed' : 'completed'
    for (const listener of listeners) listener({ type: 'settled', cause: killed ? 'kill' : 'producer', awaited: false, job })
  }
  const kill = job => tools.get('job_kill').execute({ job_id: job.id }, { agent })
  return { ctx, agent, tasks, inbox, guard, status, settle, kill, state: () => runtime.manager.settlementState(activation, activation.poke) }
}

test('DSH parks idle child, native notices wake it, last result permits disposal', async () => {
  const { tasks, inbox, guard, status, settle, state } = await fixture()
  assert.equal(guard({ name: 'bash', arguments: { run_in_background: true } }), undefined)
  assert.ok(guard({ name: 'job_output', arguments: { job_id: tasks[0].id } }))
  assert.ok(guard({ name: 'wait_agent' }))
  for (const job of tasks) {
    status('idle')
    assert.equal(state(), 'wait')
    assert.equal(inbox.nextTurn.length, 0)
    settle(job)
    assert.equal(inbox.nextStep.length, 0)
    assert.equal(inbox.nextTurn.shift().source.kind, 'tool-jobs')
    assert.equal(guard({ name: 'job_output', arguments: { job_id: job.id } }), undefined)
  }
  status('idle')
  assert.equal(state(), 'ready')
  assert.equal(guard({ name: 'wait_agent' }), undefined)
  assert.ok(guard({ name: 'job_output', arguments: { wait: true } }))
})

test('root and aborted child are not parked', async () => {
  const root = await fixture('user')
  root.status('idle')
  assert.equal(root.state(), 'ready')
  const child = await fixture()
  child.ctx.emit('session/event', child.agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  child.status('idle')
  assert.equal(child.state(), 'ready')
})

test('suppressed notices do not leave a child parked after the last settlement', async () => {
  const { status, settle, kill, tasks, state, inbox } = await fixture()
  for (const task of tasks) await kill(task)
  status('idle')
  settle(tasks[0])
  await Promise.resolve()
  assert.equal(state(), 'wait')
  settle(tasks[1])
  await Promise.resolve()
  assert.equal(state(), 'ready')
  assert.equal(inbox.nextTurn.length, 0)
})
