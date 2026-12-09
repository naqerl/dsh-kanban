/**
 * Kanban host half: durable per-project boards, one planning session per task,
 * an implementation session dispatched when a task is approved into To-do, the
 * board HTTP API the Web client reads, and the agent-facing `kanban_*` tools.
 *
 * The board is one JSON snapshot plus a directory of uploaded files under
 * `dataDir` (default `$DSH_HOME/plugin-data/kanban`). Every mutation rewrites
 * the snapshot atomically; the Web client polls `GET /kanban/api/state` for a
 * frozen view and never writes state of its own.
 * @module @local/kanban-dsh
 */
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

/** Columns of every board row, in display order. */
const STATUSES = ['backlog', 'todo', 'in-progress', 'done', 'delivered']

/** Human labels for the five columns. */
const COLUMN_LABELS = {
  backlog: 'Backlog',
  todo: 'To-do',
  'in-progress': 'In progress',
  done: 'Done',
  delivered: 'Delivered',
}

/** Largest JSON request body the board API accepts (base64 attachments included). */
const MAX_BODY_BYTES = 40 * 1024 * 1024

/** Most recent activity entries retained per task. */
const ACTIVITY_LIMIT = 40

/** Tasks whose implementation session is being created right now, to keep dispatch single-flight. */
const DISPATCHING = new Set()

/**
 * How long a running implementation may hold its checkout before the lane is considered
 * abandoned. Two implementations editing one directory is the failure this guards against,
 * but a worker that never reports back must not block the lane forever.
 */
const LANE_STALE_MS = 2 * 60 * 60 * 1000

/** Required host services: routing, agent tools, and Session orchestration. */
export const inject = ['webServer', 'tools', 'sessionController']

/** Latest timestamp in the board's own vocabulary. */
const now = () => new Date().toISOString()

/** Fresh durable identifier. */
const newId = () => randomUUID()

/**
 * Resolve the board data directory: `DSH_HOME/plugin-data/kanban`, or
 * `DSH_KANBAN_DATA_DIR` when set (tests and demos use a throwaway directory so
 * they never touch the real board).
 */
function defaultDataDir() {
  if (process.env.DSH_KANBAN_DATA_DIR) return path.resolve(process.env.DSH_KANBAN_DATA_DIR)
  const home = process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
  return path.join(home, 'plugin-data', 'kanban')
}

/**
 * One message DSH agents accept as a fresh user turn.
 * @param text - model-facing text.
 * @returns the identified, frozen user message.
 */
function userMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([{ type: 'text', text }]),
    source: Object.freeze({ kind: 'user' }),
  })
}

/** Durable per-project boards and their tasks, backed by one JSON snapshot. */
class BoardStore {
  /**
   * @param ctx - host context (used to report failed writes).
   * @param dir - directory holding `board.json` and `attachments/`.
   */
  constructor(ctx, dir) {
    this.ctx = ctx
    this.dir = dir
    this.file = path.join(dir, 'board.json')
    this.attachmentsDir = path.join(dir, 'attachments')
    this.state = undefined
    this.loading = undefined
    this.writes = Promise.resolve()
  }

  /** Load the snapshot once, creating the data directory on first use. */
  async load() {
    if (this.state !== undefined) return this.state
    if (this.loading === undefined) {
      this.loading = (async () => {
        await mkdir(this.attachmentsDir, { recursive: true })
        let raw
        try {
          raw = await readFile(this.file, 'utf8')
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
        if (raw === undefined) {
          this.state = { version: 1, projects: [], tasks: [] }
          return this.state
        }
        try {
          const parsed = JSON.parse(raw)
          this.state = {
            version: 1,
            projects: Array.isArray(parsed.projects) ? parsed.projects : [],
            tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
          }
        } catch (error) {
          this.ctx.logger?.('kanban')?.warn?.(`board.json is not readable JSON, starting empty: ${String(error)}`)
          this.state = { version: 1, projects: [], tasks: [] }
        }
        return this.state
      })()
    }
    return this.loading
  }

  /** Persist the current snapshot with an atomic rename, serialized behind earlier writes. */
  save() {
    const snapshot = JSON.stringify(this.state, undefined, 2)
    this.writes = this.writes
      .then(async () => {
        await mkdir(this.dir, { recursive: true })
        const temporary = `${this.file}.${process.pid}.tmp`
        await writeFile(temporary, snapshot, 'utf8')
        await rename(temporary, this.file)
      })
      .catch((error) => {
        this.ctx.logger?.('kanban')?.warn?.(`board snapshot write failed: ${String(error)}`)
      })
    return this.writes
  }

  /** @returns every project, in board order. */
  projects() {
    return [...this.state.projects]
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.createdAt.localeCompare(b.createdAt))
  }

  /** @param projectId - project identity. @returns the project or undefined. */
  project(projectId) {
    return this.state.projects.find(project => project.id === projectId)
  }

  /** @param taskId - task identity. @returns the task or undefined. */
  task(taskId) {
    return this.state.tasks.find(task => task.id === taskId)
  }

  /**
   * Append one bounded activity entry to a task.
   * @param task - task to annotate.
   * @param kind - machine-readable kind.
   * @param text - human-readable line.
   */
  static activity(task, kind, text) {
    task.activity = [...(task.activity ?? []), { at: now(), kind, text }].slice(-ACTIVITY_LIMIT)
  }
}

/** Read a request body up to `limit` bytes. */
async function readBody(req, limit = MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw Object.assign(new Error('request body too large'), { statusCode: 413 })
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** Parse a JSON request body, tolerating an empty body. */
async function readJson(req, limit = MAX_BODY_BYTES) {
  const body = await readBody(req, limit)
  if (body.length === 0) return {}
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    throw Object.assign(new Error('request body must be JSON'), { statusCode: 400 })
  }
}

/** Send one JSON response. */
function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

/** Strip anything that could escape the attachments directory from an upload name. */
function safeFileName(name) {
  const base = String(name ?? 'file').replaceAll('\\', '/').split('/').pop() ?? 'file'
  const cleaned = base.replaceAll(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '')
  return (cleaned.length === 0 ? 'file' : cleaned).slice(0, 96)
}

/**
 * Compile a route pattern (`/kanban/api/tasks/:taskId`) into a matcher.
 * @param pattern - route path with `:name` parameters.
 * @returns matcher over a URL pathname.
 */
function compilePattern(pattern) {
  const keys = []
  const source = pattern
    .split('/')
    .map((segment) => {
      if (!segment.startsWith(':')) return segment.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
      keys.push(segment.slice(1))
      return '([^/]+)'
    })
    .join('/')
  const regexp = new RegExp(`^${source}$`)
  return (pathname) => {
    const match = regexp.exec(pathname)
    if (match === null) return undefined
    const params = {}
    keys.forEach((key, index) => {
      params[key] = decodeURIComponent(match[index + 1] ?? '')
    })
    return params
  }
}

/**
 * Resolve which Workspace holds a project, when the Workspace service knows one.
 * @param ctx - host context.
 * @param project - board project.
 * @returns the workspace id, when known.
 */
function resolveWorkspaceId(ctx, project) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return undefined
  if (project.workspaceId !== undefined && registry.get?.(project.workspaceId) !== undefined) return project.workspaceId
  if (typeof project.path === 'string' && project.path.length > 0) {
    try {
      const workspace = registry.resolveByPath?.(project.path)
      if (workspace?.id !== undefined) {
        project.workspaceId = workspace.id
        return workspace.id
      }
    } catch {
      // The project directory is not an attached Workspace; fall back to `cwd`.
    }
  }
  return undefined
}

/**
 * Resolve the live agent of a Session, resuming it from history when needed.
 * @param ctx - host context.
 * @param sessionId - durable Session identity.
 * @returns the agent.
 */
async function resolveAgent(ctx, sessionId) {
  const controller = ctx.get('sessionController')
  const resolved = await controller.resolveAgent(sessionId)
  if (resolved !== undefined && typeof resolved === 'object' && 'agent' in resolved) return resolved.agent
  if (resolved !== undefined && typeof resolved === 'object' && 'error' in resolved) throw resolved.error
  throw new Error(`session ${sessionId} did not resolve to an agent`)
}

/**
 * Create one ordinary Session for a task and hand it its opening brief.
 * @param ctx - host context.
 * @param store - board store.
 * @param project - owning project.
 * @param title - session title.
 * @param brief - opening user-message text.
 * @returns the created session id.
 */
async function createTaskSession(ctx, store, project, title, brief) {
  const controller = ctx.get('sessionController')
  if (controller === undefined) throw Object.assign(new Error('session controller unavailable'), { statusCode: 503 })
  const workspaceId = resolveWorkspaceId(ctx, project)
  const created = await controller.create(workspaceId === undefined
    ? { cwd: project.path ?? homedir() }
    : { workspaceId })
  const sessionId = created.sessionId
  let agent
  try {
    agent = await resolveAgent(ctx, sessionId)
  } catch (error) {
    throw Object.assign(
      new Error(`session ${sessionId} was created but its agent is unavailable: ${String(error)}`),
      { statusCode: 502 },
    )
  }
  try {
    ctx.get('sessionTitle')?.rename?.(agent.session, title)
  } catch {
    // A title is cosmetic; the session itself exists.
  }
  agent.followup(userMessage(brief))
  return sessionId
}

/** Render the attachment block common to both briefs. */
function attachmentLines(task) {
  const attachments = task.attachments ?? []
  if (attachments.length === 0) return ''
  return ['## Attachments', ...attachments.map(item => `- ${item.path} (${item.mime || 'unknown type'})`)].join('\n')
}

/** Render the task header shared by both briefs. */
function taskPreamble(project, task) {
  return [
    `Kanban task: ${task.title}`,
    `Task id: ${task.id}`,
    `Project: ${project.name}${project.path === undefined ? '' : ` (${project.path})`}`,
    `Column: ${COLUMN_LABELS[task.status] ?? task.status}`,
  ].join('\n')
}

/** Opening brief for a task's planning session. */
function plannerBrief(project, task) {
  const body = (task.body ?? '').trim()
  return [
    'You are the planning agent for one kanban task. You have the full tool set: shell, files, web, subagents.',
    '',
    taskPreamble(project, task),
    '',
    '## Mode: planning',
    'You are in planning mode. Investigate the project, ask the human clarifying questions, and produce a plan.',
    'Do not modify project files and do not start implementing: the human approves the plan by moving the card to',
    '"To-do", which hands the task to a separate implementation agent.',
    '',
    '## Keeping the card in sync',
    'The card body is your plan. Rewrite it with `kanban_task_update` (bodyMode "replace") whenever the plan',
    'changes; append short notes with bodyMode "append". Keep it short, concrete, and checkbox-shaped so the',
    'implementation agent can follow it. You may re-read the card at any time with `kanban_task_get`.',
    '',
    '## Current card body',
    body.length === 0 ? '(empty)' : body,
    '',
    attachmentLines(task),
    '',
    '## How to hand off',
    'When the human agrees, say you are ready and that moving the card to To-do starts implementation.',
  ].filter(line => line !== '').join('\n')
}

/** Opening brief for a task's implementation session. */
function workerBrief(project, task) {
  const body = (task.body ?? '').trim()
  return [
    'You are the implementation agent for one kanban task. The human approved this task by moving it to To-do,',
    'so implement it now. You have the full tool set: shell, files, web, subagents.',
    '',
    taskPreamble(project, task),
    '',
    '## The approved plan / task body',
    body.length === 0 ? '(no plan body; inspect the project and implement what the title asks for)' : body,
    '',
    attachmentLines(task),
    '',
    '## Landing',
    ...(project.push
      ? [
          'This project is cleared for deployment, so its branches may be pushed. Work on a branch named',
          '`kanban/<task-slug>` — never directly on the default branch. When the work is verified, commit it,',
          'push the branch to `origin`, and append the branch name plus its compare URL to the card.',
          'Do not open pull requests and do not merge; landing the branch is the human\'s decision.',
        ]
      : [
          'This project is not cleared for deployment, so do not push and do not open pull requests. Commit on a',
          'branch named `kanban/<task-slug>` and leave it local. Append the branch name and `git log --oneline -1`',
          'to the card so the human can land it by hand.',
        ]),
    '',
    '## Definition of done',
    '1. Call `kanban_task_update` with status "in-progress" before you start changing files.',
    '2. Do the work thoroughly, verify it (run the relevant tests or a build), and fix what you break.',
    '3. When done, call `kanban_task_update` with status "done", bodyMode "append", and a short report of what',
    '   changed, where, and how you verified it.',
    '4. If you are blocked and need a human decision, append the question to the body and explain in your reply;',
    '   leave the card in a column that reflects reality.',
    '5. Never touch other tasks; you own exactly this one.',
  ].filter(line => line !== '').join('\n')
}

/** The client-facing snapshot: every project, task, and column definition. */
function publicState(store) {
  const projects = store.projects().map(project => ({
    id: project.id,
    name: project.name,
    path: project.path,
    order: project.order ?? 0,
    workspaceId: project.workspaceId,
    createdAt: project.createdAt,
  }))
  const tasks = [...store.state.tasks]
    .sort((a, b) => a.projectId.localeCompare(b.projectId)
      || (a.order ?? 0) - (b.order ?? 0)
      || a.createdAt.localeCompare(b.createdAt))
    .map(task => ({
      id: task.id,
      projectId: task.projectId,
      title: task.title,
      body: task.body,
      status: task.status,
      order: task.order ?? 0,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      plannerSessionId: task.plannerSessionId,
      workerSessionId: task.workerSessionId,
      workerState: task.workerState,
      approvedVersion: task.approvedVersion ?? 0,
      attachments: (task.attachments ?? []).map(item => ({
        id: item.id,
        name: item.name,
        mime: item.mime,
        size: item.size,
        createdAt: item.createdAt,
        url: `/kanban/api/tasks/${task.id}/attachments/${item.id}`,
      })),
      activity: task.activity ?? [],
    }))
  return {
    columns: STATUSES.map(status => ({ id: status, label: COLUMN_LABELS[status] })),
    projects,
    tasks,
  }
}

/** The client-facing shape of one task. */
function publicTask(store, task) {
  return publicState(store).tasks.find(item => item.id === task.id)
}

/**
 * Apply a validated patch to a task, recording status transitions and approval versions.
 * @param task - task to mutate.
 * @param patch - title/body/bodyMode/status/order/projectId.
 * @returns whether the status changed.
 */
function applyTaskPatch(task, patch) {
  const previousStatus = task.status
  if (typeof patch.title === 'string' && patch.title.trim().length > 0) task.title = patch.title.trim().slice(0, 300)
  if (typeof patch.body === 'string') {
    task.body = patch.bodyMode === 'append' && (task.body ?? '').length > 0
      ? `${task.body}\n\n${patch.body}`
      : patch.body
  }
  if (typeof patch.status === 'string' && STATUSES.includes(patch.status) && patch.status !== task.status) {
    task.status = patch.status
  }
  if (patch.order !== undefined && Number.isFinite(Number(patch.order))) task.order = Number(patch.order)
  const changed = task.status !== previousStatus
  if (changed) {
    BoardStore.activity(task, 'status', `${COLUMN_LABELS[previousStatus]} → ${COLUMN_LABELS[task.status]}`)
    if (task.status === 'todo') task.approvedVersion = (task.approvedVersion ?? 0) + 1
    if (task.status === 'done' || task.status === 'delivered') task.workerState = 'done'
    if (task.status === 'backlog') task.workerState = undefined
  }
  task.updatedAt = now()
  return changed
}

/**
 * Create the implementation session for one approved task.
 * @param ctx - host context.
 * @param store - board store.
 * @param task - approved task.
 * @param options.force - dispatch even when this approval was already dispatched.
 * @returns the implementation session id.
 */
async function dispatchWorker(ctx, store, task, { force = false } = {}) {
  if (DISPATCHING.has(task.id)) return { sessionId: task.workerSessionId, reused: true }
  if (!force && task.workerSessionId !== undefined && task.workerForVersion === (task.approvedVersion ?? 0)) {
    return { sessionId: task.workerSessionId, reused: true }
  }
  const project = store.project(task.projectId)
  if (project === undefined) throw Object.assign(new Error('project not found'), { statusCode: 404 })
  if (!force && laneBusy(store, task)) {
    task.workerState = 'queued'
    task.queuedAt = now()
    task.updatedAt = now()
    BoardStore.activity(task, 'worker', 'queued: another implementation is running in this checkout')
    await store.save()
    return { queued: true }
  }
  DISPATCHING.add(task.id)
  try {
    task.workerState = 'running'
    task.workerStartedAt = now()
    BoardStore.activity(task, 'worker', 'implementation agent started')
    const sessionId = await createTaskSession(ctx, store, project, `Implement: ${task.title}`, workerBrief(project, task))
    task.workerSessionId = sessionId
    task.workerForVersion = task.approvedVersion ?? 0
    task.workerState = 'running'
    task.updatedAt = now()
    await store.save()
    return { sessionId }
  } catch (error) {
    task.workerState = 'failed'
    BoardStore.activity(task, 'worker', `dispatch failed: ${error instanceof Error ? error.message : String(error)}`)
    await store.save()
    throw error
  } finally {
    DISPATCHING.delete(task.id)
  }
}

/**
 * The checkout an implementation works in. Tasks that resolve to the same directory share a
 * lane and are dispatched one at a time, so two agents never edit the same tree at once.
 * @param store - board store.
 * @param task - any task.
 * @returns lane identifier.
 */
function laneKey(store, task) {
  const project = store.project(task.projectId)
  return project?.path ?? `project:${task.projectId}`
}

/**
 * Whether another task is still being implemented in this task's lane.
 * @param store - board store.
 * @param task - the task waiting for the lane.
 * @returns true when the lane is occupied.
 */
function laneBusy(store, task) {
  const key = laneKey(store, task)
  const cutoff = Date.now() - LANE_STALE_MS
  return store.state.tasks.some(item => {
    if (item.id === task.id || item.workerState !== 'running') return false
    if (laneKey(store, item) !== key) return false
    if (item.status === 'done' || item.status === 'delivered' || item.status === 'backlog') return false
    const started = Date.parse(item.workerStartedAt ?? '')
    if (Number.isFinite(started) && started < cutoff) {
      item.workerState = 'stale'
      BoardStore.activity(item, 'worker', 'lane released: no finish after two hours')
      return false
    }
    return true
  })
}

/**
 * Dispatch the oldest task queued behind a finished implementation in the same lane.
 * @param ctx - host context.
 * @param store - board store.
 * @param task - a task in the lane that just changed.
 */
async function pumpLane(ctx, store, task) {
  const key = laneKey(store, task)
  const pending = store.state.tasks
    .filter(item => item.status === 'todo' && item.workerState === 'queued' && laneKey(store, item) === key)
    .sort((a, b) => String(a.queuedAt ?? a.updatedAt).localeCompare(String(b.queuedAt ?? b.updatedAt)))
  for (const next of pending) {
    if (laneBusy(store, next)) return
    next.workerState = undefined
    next.queuedAt = undefined
    await dispatchWorker(ctx, store, next).catch(() => undefined)
    return
  }
}

/** Free the lane when a task stops occupying it (done, delivered, or back in the backlog). */
async function releaseLane(ctx, store, task) {
  if (task.status !== 'done' && task.status !== 'delivered' && task.status !== 'backlog') return
  await pumpLane(ctx, store, task)
}

/**
 * Dispatch the implementation session when a task is sitting in To-do awaiting approval handling.
 * @param ctx - host context.
 * @param store - board store.
 * @param task - task that may need a worker.
 * @param options.force - dispatch even when already dispatched.
 */
async function maybeAutoDispatch(ctx, store, task, { force = false } = {}) {
  if (task.status !== 'todo') return undefined
  if (!force && task.workerSessionId !== undefined && task.workerForVersion === (task.approvedVersion ?? 0)) return undefined
  return dispatchWorker(ctx, store, task, { force })
}

/**
 * Register the board HTTP API under the `/kanban/api/` prefix.
 * @param ctx - host context.
 * @param store - board store.
 * @returns disposer of the route.
 */
function registerHttp(ctx, store) {
  const routes = []
  const route = (method, pattern, handler) => {
    routes.push({ method, match: compilePattern(pattern), handler })
  }

  const taskOf = (params) => {
    const task = store.task(params.taskId)
    if (task === undefined) throw Object.assign(new Error(`task ${params.taskId} not found`), { statusCode: 404 })
    return task
  }
  const projectOf = (projectId) => {
    const project = store.project(projectId)
    if (project === undefined) throw Object.assign(new Error(`project ${projectId} not found`), { statusCode: 404 })
    return project
  }

  route('GET', '/kanban/api/state', async (req, res) => {
    await store.load()
    sendJson(res, 200, publicState(store))
  })

  route('POST', '/kanban/api/projects', async (req, res) => {
    await store.load()
    const body = await readJson(req, 64 * 1024)
    const name = String(body.name ?? '').trim()
    if (name.length === 0) throw Object.assign(new Error('project name is required'), { statusCode: 400 })
    const project = {
      id: newId(),
      name: name.slice(0, 120),
      path: typeof body.path === 'string' && body.path.trim().length > 0 ? path.resolve(body.path.trim()) : undefined,
      push: body.push === true,
      order: store.state.projects.length,
      createdAt: now(),
    }
    store.state.projects.push(project)
    resolveWorkspaceId(ctx, project)
    await store.save()
    sendJson(res, 201, { project })
  })

  route('PATCH', '/kanban/api/projects/:projectId', async (req, res) => {
    await store.load()
    const project = projectOf(req.params.projectId)
    const body = await readJson(req, 64 * 1024)
    if (typeof body.name === 'string' && body.name.trim().length > 0) project.name = body.name.trim().slice(0, 120)
    if (typeof body.path === 'string') {
      project.path = body.path.trim().length === 0 ? undefined : path.resolve(body.path.trim())
      delete project.workspaceId
      resolveWorkspaceId(ctx, project)
    }
    if (typeof body.push === 'boolean') project.push = body.push
    await store.save()
    sendJson(res, 200, { project })
  })

  route('DELETE', '/kanban/api/projects/:projectId', async (req, res) => {
    await store.load()
    const project = projectOf(req.params.projectId)
    const removed = store.state.tasks.filter(task => task.projectId === project.id)
    // A board with work on it is deleted only when the caller says so explicitly:
    // a stray cleanup script must not be able to wipe real tasks by accident.
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (removed.length > 0 && url.searchParams.get('confirm') !== '1') {
      sendJson(res, 409, { error: `project "${project.name}" still has ${removed.length} task(s); repeat with ?confirm=1 to delete them` })
      return
    }
    store.state.tasks = store.state.tasks.filter(task => task.projectId !== project.id)
    store.state.projects = store.state.projects.filter(item => item.id !== project.id)
    await store.save()
    await Promise.all(removed.map(task => rm(path.join(store.attachmentsDir, task.id), { recursive: true, force: true })))
    sendJson(res, 200, { removedTasks: removed.length })
  })

  route('POST', '/kanban/api/tasks', async (req, res) => {
    await store.load()
    const body = await readJson(req, 1024 * 1024)
    const project = store.project(String(body.projectId ?? ''))
    if (project === undefined) throw Object.assign(new Error('project not found'), { statusCode: 400 })
    const title = String(body.title ?? '').trim()
    const status = STATUSES.includes(body.status) ? body.status : 'backlog'
    const task = {
      id: newId(),
      projectId: project.id,
      title: title.length === 0 ? 'Untitled task' : title.slice(0, 300),
      body: typeof body.body === 'string' ? body.body : '',
      status,
      order: store.state.tasks.filter(item => item.projectId === project.id && item.status === status).length,
      createdAt: now(),
      updatedAt: now(),
      attachments: [],
      activity: [],
      approvedVersion: status === 'todo' ? 1 : 0,
    }
    store.state.tasks.push(task)
    BoardStore.activity(task, 'created', 'task created')
    await store.save()
    if (status === 'todo') await maybeAutoDispatch(ctx, store, task).catch(() => undefined)
    sendJson(res, 201, { task: publicTask(store, task) })
  })

  route('PATCH', '/kanban/api/tasks/:taskId', async (req, res) => {
    await store.load()
    const task = taskOf(req.params)
    const body = await readJson(req, 4 * 1024 * 1024)
    if (typeof body.projectId === 'string' && store.project(body.projectId) !== undefined) task.projectId = body.projectId
    const statusChanged = applyTaskPatch(task, body)
    await store.save()
    if (statusChanged) {
      if (task.status === 'todo') await maybeAutoDispatch(ctx, store, task).catch(() => undefined)
      else await releaseLane(ctx, store, task).catch(() => undefined)
    }
    sendJson(res, 200, { task: publicTask(store, task) })
  })

  route('DELETE', '/kanban/api/tasks/:taskId', async (req, res) => {
    await store.load()
    const task = taskOf(req.params)
    store.state.tasks = store.state.tasks.filter(item => item.id !== task.id)
    await store.save()
    await rm(path.join(store.attachmentsDir, task.id), { recursive: true, force: true })
    sendJson(res, 200, { ok: true })
  })

  route('POST', '/kanban/api/tasks/:taskId/planner', async (req, res) => {
    await store.load()
    const task = taskOf(req.params)
    const project = projectOf(task.projectId)
    const body = await readJson(req, 64 * 1024)
    if (body.recreate === true) task.plannerSessionId = undefined
    if (typeof task.plannerSessionId === 'string') {
      try {
        const agent = await resolveAgent(ctx, task.plannerSessionId)
        agent.followup(userMessage('The human reopened this task card. Continue planning from the current card body; call `kanban_task_get` if you need the latest text.'))
        sendJson(res, 200, { sessionId: task.plannerSessionId })
        return
      } catch {
        task.plannerSessionId = undefined
      }
    }
    const sessionId = await createTaskSession(ctx, store, project, `Plan: ${task.title}`, plannerBrief(project, task))
    task.plannerSessionId = sessionId
    task.updatedAt = now()
    BoardStore.activity(task, 'planner', 'planning agent started')
    await store.save()
    sendJson(res, 201, { sessionId })
  })

  route('POST', '/kanban/api/tasks/:taskId/worker', async (req, res) => {
    await store.load()
    const task = taskOf(req.params)
    const body = await readJson(req, 64 * 1024)
    const result = await dispatchWorker(ctx, store, task, { force: body.force !== false })
    sendJson(res, 200, result)
  })

  route('POST', '/kanban/api/tasks/:taskId/attachments', async (req, res) => {
    await store.load()
    const task = taskOf(req.params)
    const body = await readJson(req)
    const name = safeFileName(body.name)
    const data = String(body.data ?? '')
    const comma = data.indexOf(',')
    const base64 = data.startsWith('data:') && comma >= 0 ? data.slice(comma + 1) : data
    const bytes = Buffer.from(base64, 'base64')
    if (bytes.length === 0) throw Object.assign(new Error('attachment is empty'), { statusCode: 400 })
    const directory = path.join(store.attachmentsDir, task.id)
    await mkdir(directory, { recursive: true })
    const id = newId()
    const filePath = path.join(directory, `${id}-${name}`)
    await writeFile(filePath, bytes)
    const mime = typeof body.mime === 'string' && body.mime.length > 0 ? body.mime : 'application/octet-stream'
    task.attachments = [...(task.attachments ?? []), { id, name, mime, size: bytes.length, path: filePath, createdAt: now() }]
    task.updatedAt = now()
    BoardStore.activity(task, 'attachment', `attached ${name}`)
    await store.save()
    sendJson(res, 201, {
      attachment: {
        id,
        name,
        mime,
        size: bytes.length,
        createdAt: now(),
        url: `/kanban/api/tasks/${task.id}/attachments/${id}`,
      },
    })
  })

  route('GET', '/kanban/api/tasks/:taskId/attachments/:attachmentId', async (req, res) => {
    await store.load()
    const task = taskOf(req.params)
    const attachment = (task.attachments ?? []).find(item => item.id === req.params.attachmentId)
    if (attachment === undefined) throw Object.assign(new Error('attachment not found'), { statusCode: 404 })
    res.statusCode = 200
    res.setHeader('content-type', attachment.mime || 'application/octet-stream')
    res.setHeader('cache-control', 'private, max-age=300')
    res.setHeader('content-disposition', `inline; filename="${String(attachment.name).replaceAll('"', '')}"`)
    const stream = createReadStream(attachment.path)
    stream.on('error', () => {
      if (res.headersSent) {
        res.destroy()
        return
      }
      res.statusCode = 410
      res.end()
    })
    stream.pipe(res)
  })

  route('DELETE', '/kanban/api/tasks/:taskId/attachments/:attachmentId', async (req, res) => {
    await store.load()
    const task = taskOf(req.params)
    const attachment = (task.attachments ?? []).find(item => item.id === req.params.attachmentId)
    if (attachment === undefined) throw Object.assign(new Error('attachment not found'), { statusCode: 404 })
    task.attachments = task.attachments.filter(item => item.id !== attachment.id)
    task.updatedAt = now()
    BoardStore.activity(task, 'attachment', `removed ${attachment.name}`)
    await store.save()
    await rm(attachment.path, { force: true })
    sendJson(res, 200, { ok: true })
  })

  const handler = async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const method = req.method ?? 'GET'
      for (const { method: expected, match, handler: run } of routes) {
        if (expected !== method) continue
        const params = match(url.pathname)
        if (params === undefined) continue
        const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
        const rejection = connection?.requestRejection?.(req)
        if (rejection !== undefined) {
          res.statusCode = rejection
          res.end()
          return
        }
        req.params = params
        await run(req, res)
        return
      }
      sendJson(res, 404, { error: `unknown kanban route ${method} ${url.pathname}` })
    } catch (error) {
      if (res.headersSent) {
        res.destroy()
        return
      }
      const status = typeof error?.statusCode === 'number' ? error.statusCode : 500
      sendJson(res, status, { error: error instanceof Error ? error.message : String(error) })
    }
  }

  return ctx.webServer.register({ kind: 'prefix', path: '/kanban/api', handler })
}

/** Render a tool value as one model-facing text block. */
function toolContent(value) {
  return [{ type: 'text', text: JSON.stringify(value, undefined, 2) }]
}

/**
 * The task a calling agent owns, derived from its Session identity.
 * @param store - board store.
 * @param exec - tool execution context.
 * @returns the task, when the caller is a kanban task agent.
 */
function callerTask(store, exec) {
  const sessionId = exec?.agent?.session?.id
  if (typeof sessionId !== 'string') return undefined
  return store.state.tasks.find(task => task.plannerSessionId === sessionId || task.workerSessionId === sessionId)
}

/**
 * Resolve the task a tool call is about: an explicit id, else the caller's own task.
 * @param store - board store.
 * @param exec - tool execution context.
 * @param requested - model-supplied task id.
 * @returns the task.
 */
function resolvedTask(store, exec, requested) {
  const own = callerTask(store, exec)
  const taskId = typeof requested === 'string' && requested.length > 0 ? requested : own?.id
  if (taskId === undefined) throw new Error('taskId is required: this agent is not attached to a kanban task')
  const task = store.task(taskId)
  if (task === undefined) throw new Error(`task ${taskId} not found`)
  if (own !== undefined && own.id !== task.id) throw new Error(`this agent owns task ${own.id} and may not edit task ${task.id}`)
  return task
}

/**
 * Register the agent-facing kanban tools.
 * @param ctx - host context.
 * @param store - board store.
 * @returns disposer of every tool.
 */
function registerTools(ctx, store) {
  const list = ctx.tools.register({
    name: 'kanban_task_list',
    description: 'List the tasks of one kanban project, or of every project. Returns id, title, column, and a short body excerpt.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project id; omit to list every project.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { tasks: { type: 'array', items: { type: 'object' } } },
        additionalProperties: true,
      },
      render: (args, value) => toolContent(value),
    },
    async execute(args) {
      await store.load()
      const projectId = typeof args?.projectId === 'string' ? args.projectId : undefined
      const tasks = store.state.tasks
        .filter(task => projectId === undefined || task.projectId === projectId)
        .map(task => ({
          id: task.id,
          project: store.project(task.projectId)?.name,
          title: task.title,
          status: task.status,
          excerpt: (task.body ?? '').slice(0, 200),
        }))
      return { tasks }
    },
  })

  const get = ctx.tools.register({
    name: 'kanban_task_get',
    description: 'Read one kanban task: title, column, full body, and attachment paths. Defaults to the task this agent owns.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task id; omit for the task this agent owns.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { task: { type: 'object' } },
        additionalProperties: true,
      },
      render: (args, value) => toolContent(value),
    },
    async execute(args, exec) {
      await store.load()
      const task = resolvedTask(store, exec, args?.taskId)
      return {
        task: {
          id: task.id,
          project: store.project(task.projectId)?.name,
          title: task.title,
          status: task.status,
          body: task.body,
          attachments: (task.attachments ?? []).map(item => ({ name: item.name, mime: item.mime, path: item.path })),
        },
      }
    },
  })

  const update = ctx.tools.register({
    name: 'kanban_task_update',
    description: 'Update one kanban task: replace or append its body (the plan/report), retitle it, or move it to another column. Defaults to the task this agent owns.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task id; omit for the task this agent owns.' },
        title: { type: 'string', description: 'New title.' },
        body: { type: 'string', description: 'New body text, or text to append.' },
        bodyMode: { type: 'string', enum: ['replace', 'append'], description: 'How to apply body; defaults to replace.' },
        status: { type: 'string', enum: STATUSES, description: 'Target column.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { task: { type: 'object' } },
        additionalProperties: true,
      },
      render: (args, value) => toolContent(value),
    },
    async execute(args, exec) {
      await store.load()
      const task = resolvedTask(store, exec, args?.taskId)
      const statusChanged = applyTaskPatch(task, {
        title: args?.title,
        body: args?.body,
        bodyMode: args?.bodyMode,
        status: args?.status,
      })
      await store.save()
      if (statusChanged) {
        if (task.status === 'todo') await maybeAutoDispatch(ctx, store, task).catch(() => undefined)
        else await releaseLane(ctx, store, task).catch(() => undefined)
      }
      return { task: { id: task.id, title: task.title, status: task.status, body: task.body } }
    },
  })

  return () => {
    list()
    get()
    update()
  }
}

/**
 * Stand up the board store, HTTP API, and agent tools.
 * @param ctx - host context.
 */
export function apply(ctx) {
  const store = new BoardStore(ctx, defaultDataDir())
  ctx.effect(() => registerHttp(ctx, store), 'kanban: board HTTP API')
  ctx.effect(() => registerTools(ctx, store), 'kanban: task tools')
}
