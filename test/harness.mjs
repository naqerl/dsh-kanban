/**
 * Host-half harness: drives the board HTTP API and the task tools through a
 * stub Cordis context, so the plugin's logic is exercised without a live dsh
 * process. Run with `node test/harness.mjs`.
 */
import assert from 'node:assert/strict'
import { Readable, Writable } from 'node:stream'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const workdir = await mkdtemp(path.join(tmpdir(), 'kanban-harness-'))
process.env.DSH_HOME = workdir

const { apply } = await import('../index.js')

const routes = []
const tools = new Map()
const sessions = []
let counter = 0

const sessionController = {
  async create(options) {
    counter += 1
    const sessionId = `session-${counter}`
    sessions.push({ sessionId, options, followups: [] })
    return { sessionId }
  },
  async resolveAgent(sessionId) {
    const session = sessions.find(item => item.sessionId === sessionId)
    return {
      agent: {
        session: { id: sessionId },
        followup(message) {
          session.followups.push(message)
        },
      },
    }
  },
}

const services = {
  sessionController,
  connection: {
    requestRejection(req) {
      const cookie = req.headers?.cookie ?? ''
      return cookie.includes('dsh_token') ? undefined : 401
    },
  },
  sessionTitle: { rename() {} },
}

const ctx = {
  get(name) {
    return services[name]
  },
  logger() {
    return { warn() {}, info() {}, debug() {}, error() {} }
  },
  effect(fn) {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  webServer: {
    register(route) {
      routes.push(route)
      return () => {}
    },
  },
  tools: {
    register(definition) {
      tools.set(definition.name, definition)
      return () => {}
    },
  },
}

apply(ctx)

const route = routes[0]
assert.ok(route !== undefined, 'the board HTTP route is registered')

/**
 * Run one request through the registered prefix route.
 * @param method - HTTP method.
 * @param pathname - path under /kanban/api.
 * @param options - body and headers.
 * @returns the response.
 */
async function call(method, pathname, { body, headers = {} } = {}) {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
  const req = Readable.from(payload === undefined ? [] : [payload])
  req.url = pathname
  req.method = method
  req.headers = { cookie: 'dsh_token=test', ...headers }
  let status = 0
  let text = ''
  const responseHeaders = {}
  const chunks = []
  class Response extends Writable {
    constructor() {
      super()
      this.statusCode = 200
      this.headersSent = false
    }
    _write(chunk, _encoding, callback) {
      this.headersSent = true
      chunks.push(Buffer.from(chunk))
      callback()
    }
    setHeader(key, value) {
      responseHeaders[key] = value
    }
    end(chunk) {
      this.headersSent = true
      return super.end(chunk)
    }
    destroy() {}
  }
  const res = new Response()
  const finished = new Promise(resolve => res.on('finish', resolve))
  await route.handler(req, res)
  await finished
  status = res.statusCode
  text = Buffer.concat(chunks).toString()
  let json = undefined
  try {
    json = text.length === 0 ? undefined : JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status, json, headers: responseHeaders, text }
}

// 1. empty state
{
  const result = await call('GET', '/kanban/api/state')
  assert.equal(result.status, 200)
  assert.deepEqual(result.json.projects, [])
  assert.deepEqual(result.json.tasks, [])
  assert.equal(result.json.columns.length, 5)
}
console.log('ok 1 empty state')

// 2. auth fence
{
  const result = await call('GET', '/kanban/api/state', { headers: { cookie: '' } })
  assert.equal(result.status, 401)
}
console.log('ok 2 auth fence')

// 3. create a project
let projectId
{
  const result = await call('POST', '/kanban/api/projects', { body: { name: 'Project A', path: '/tmp' } })
  assert.equal(result.status, 201, result.text)
  projectId = result.json.project.id
}
console.log('ok 3 project created')

// 4. create a backlog task
let taskId
{
  const result = await call('POST', '/kanban/api/tasks', { body: { projectId, title: 'Ship the board', status: 'backlog' } })
  assert.equal(result.status, 201, result.text)
  taskId = result.json.task.id
  assert.equal(result.json.task.status, 'backlog')
}
console.log('ok 4 task created')

// 5. create the planning session
{
  const result = await call('POST', `/kanban/api/tasks/${taskId}/planner`, {})
  assert.equal(result.status, 201, result.text)
  const session = sessions.at(-1)
  assert.equal(session.options.cwd, '/tmp')
  assert.equal(session.followups.length, 1)
  assert.match(session.followups[0].content[0].text, /planning mode/)
  assert.match(session.followups[0].content[0].text, new RegExp(taskId))
}
console.log('ok 5 planner session')

// 6. attachment upload + read back
{
  const result = await call('POST', `/kanban/api/tasks/${taskId}/attachments`, {
    body: { name: 'shot.png', mime: 'image/png', data: Buffer.from('hello').toString('base64') },
  })
  assert.equal(result.status, 201, result.text)
  const attachment = result.json.attachment
  assert.equal(attachment.size, 5)
  const read = await call('GET', `/kanban/api/tasks/${taskId}/attachments/${attachment.id}`)
  assert.equal(read.status, 200)
  assert.equal(read.headers['content-type'], 'image/png')
}
console.log('ok 6 attachment upload + download')

// 7. the task tools exclude unrelated sessions and update their own task
{
  const list = tools.get('kanban_task_list')
  const get = tools.get('kanban_task_get')
  const update = tools.get('kanban_task_update')
  assert.ok(list && get && update)

  const listed = await list.execute({}, { agent: { session: { id: 'other' } } })
  assert.equal(listed.tasks.length, 1)

  await assert.rejects(get.execute({}, { agent: { session: { id: 'other' } } }), /is not attached to a kanban task/)

  const own = await get.execute({}, { agent: { session: { id: sessions.at(-1).sessionId } } })
  assert.equal(own.task.attachments.length, 1)

  const patched = await update.execute(
    { body: '- [ ] step one', bodyMode: 'replace' },
    { agent: { session: { id: sessions.at(-1).sessionId } } },
  )
  assert.equal(patched.task.body, '- [ ] step one')
}
console.log('ok 7 task tools')

// 8. moving into To-do dispatches one implementation session
{
  const before = sessions.length
  const result = await call('PATCH', `/kanban/api/tasks/${taskId}`, { body: { status: 'todo' } })
  assert.equal(result.status, 200, result.text)
  assert.equal(sessions.length, before + 1)
  const worker = sessions.at(-1)
  assert.match(worker.followups[0].content[0].text, /implementation agent/)
  assert.match(worker.followups[0].content[0].text, /shot\.png/)
  assert.equal(result.json.task.workerSessionId, worker.sessionId)

  // A second move into To-do (a re-approval) dispatches again, but not twice for one version.
  const again = await call('PATCH', `/kanban/api/tasks/${taskId}`, { body: { status: 'todo' } })
  assert.equal(again.status, 200)
  assert.equal(sessions.length, before + 1)
}
console.log('ok 8 approval dispatches implementation agent')

// 9. the board state round-trips through the snapshot
{
  const result = await call('GET', '/kanban/api/state')
  const task = result.json.tasks.find(item => item.id === taskId)
  assert.equal(task.status, 'todo')
  assert.equal(task.attachments.length, 1)
  assert.ok(task.approvedVersion >= 1)
  assert.equal(result.json.tasks.filter(item => item.projectId === result.json.projects[0].id).length, 1)
}
console.log('ok 9 state round-trip')

// 9b. a non-empty board refuses a plain delete and needs ?confirm=1
{
  const blocked = await call('DELETE', `/kanban/api/projects/${projectId}`)
  assert.equal(blocked.status, 409)
  assert.match(blocked.json.error, /still has 1 task/)
}
console.log('ok 9b delete guard')

// 10. delete the task and the project
{
  const removed = await call('DELETE', `/kanban/api/tasks/${taskId}`)
  assert.equal(removed.status, 200)
  const project = await call('DELETE', `/kanban/api/projects/${projectId}`)
  assert.equal(project.status, 200)
  const result = await call('GET', '/kanban/api/state')
  assert.deepEqual(result.json.tasks, [])
  assert.deepEqual(result.json.projects, [])
}
console.log('ok 10 delete cascade')

// 11. one implementation at a time per checkout, and pushing is opt-in per project
{
  const created = await call('POST', '/kanban/api/projects', { body: { name: 'Lane', path: '/tmp/lane' } })
  assert.equal(created.status, 201, created.text)
  const laneProject = created.json.project.id
  assert.equal(created.json.project.push, false)

  const first = await call('POST', '/kanban/api/tasks', {
    body: { projectId: laneProject, title: 'First in lane', status: 'todo' },
  })
  assert.equal(first.status, 201, first.text)
  const firstId = first.json.task.id
  assert.equal(first.json.task.workerState, 'running')
  assert.match(sessions.at(-1).followups[0].content[0].text, /not cleared for deployment/)
  const afterFirst = sessions.length

  const second = await call('POST', '/kanban/api/tasks', {
    body: { projectId: laneProject, title: 'Second in lane', status: 'todo' },
  })
  assert.equal(second.status, 201, second.text)
  const secondId = second.json.task.id
  assert.equal(second.json.task.workerState, 'queued')
  assert.equal(second.json.task.workerSessionId, undefined)
  assert.equal(sessions.length, afterFirst, 'a queued card must not start an implementation')

  // Marking the first card done frees the lane and starts the queued one.
  const finished = await call('PATCH', `/kanban/api/tasks/${firstId}`, { body: { status: 'done' } })
  assert.equal(finished.status, 200, finished.text)
  assert.equal(sessions.length, afterFirst + 1)
  const state = await call('GET', '/kanban/api/state')
  const dispatched = state.json.tasks.find(item => item.id === secondId)
  assert.equal(dispatched.workerState, 'running')
  assert.ok(dispatched.workerSessionId)

  // Clearing a project for deployment changes the landing rules the worker receives.
  const cleared = await call('PATCH', `/kanban/api/projects/${laneProject}`, { body: { push: true } })
  assert.equal(cleared.status, 200, cleared.text)
  assert.equal(cleared.json.project.push, true)
  const third = await call('POST', '/kanban/api/tasks', {
    body: { projectId: laneProject, title: 'Landing rules', status: 'todo' },
  })
  assert.equal(third.status, 201, third.text)
  assert.equal(third.json.task.workerState, 'queued', 'the lane is still held by the second card')
  const fourth = await call('PATCH', `/kanban/api/tasks/${secondId}`, { body: { status: 'done' } })
  assert.equal(fourth.status, 200, fourth.text)
  assert.match(sessions.at(-1).followups[0].content[0].text, /cleared for deployment/)
  assert.match(sessions.at(-1).followups[0].content[0].text, /Do not open pull requests/)

  for (const id of [firstId, secondId, third.json.task.id]) await call('DELETE', `/kanban/api/tasks/${id}`)
  await call('DELETE', `/kanban/api/projects/${laneProject}`)
}
console.log('ok 11 lane serialization + opt-in push')

console.log(`\nall good — data dir ${workdir}`)
