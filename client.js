/**
 * Kanban Web client: one main panel listing every project as a row of five
 * columns, per-task cards, a task drawer with plan body, attachments, and the
 * two agent chats (planning / implementation). All state lives on the Host and
 * is read through `/kanban/api`; the panel polls it while mounted.
 */
window.__ModuleLoader__.load({
  id: '@local/kanban-dsh',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    /** Panel id: shared by the `main` key and the `sidebar.panellist` list id. */
    const PANEL_ID = 'kanban'

    /** Column accents, tinting each column head and its drop zone. */
    const ACCENT = {
      backlog: 'var(--dsw-alias-label-tertiary, #8a8f98)',
      todo: 'var(--dsw-alias-state-business-primary, #3b82f6)',
      'in-progress': 'var(--dsw-alias-state-warn-primary, #d97706)',
      done: 'var(--dsw-alias-state-success-primary, #16a34a)',
      delivered: 'var(--dsw-alias-brand-primary, #7c3aed)',
    }

    const CSS = `
.kanban-root{height:100%;min-height:0;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#16181d);font-family:inherit}
.kanban-head{display:flex;align-items:center;gap:10px;padding:12px 20px;border-bottom:1px solid var(--dsw-alias-border-l2,#e7e8ec);flex:0 0 auto}
.kanban-title{font-size:15px;font-weight:600;letter-spacing:.2px}
.kanban-sub{font-size:12px;color:var(--dsw-alias-label-tertiary,#8a8f98)}
.kanban-spacer{flex:1}
.kanban-btn{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,#d7d9de);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#16181d);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.kanban-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
.kanban-btn:disabled{opacity:.5;cursor:default}
.kanban-btn.primary{background:var(--dsw-alias-button-primary-fill,#16181d);border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff)}
.kanban-btn.danger{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:var(--dsw-alias-border-l3,#d7d9de)}
.kanban-btn.ghost{border-color:transparent;background:transparent}
.kanban-scroll{flex:1;min-height:0;overflow:auto;padding:16px 20px 90px;display:flex;flex-direction:column;gap:18px}
.kanban-row{border:1px solid var(--dsw-alias-border-l2,#e7e8ec);border-radius:14px;background:var(--dsw-alias-bg-layer-2,#f7f7f9);padding:12px}
.kanban-rowhead{display:flex;align-items:center;gap:8px;margin:0 2px 10px}
.kanban-name{font-size:13px;font-weight:600}
.kanban-path{font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8f98);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;max-width:420px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kanban-cols{display:flex;gap:10px;align-items:flex-start;overflow-x:auto;padding-bottom:2px}
.kanban-col{box-sizing:border-box;flex:1 1 0;min-width:186px;display:flex;flex-direction:column;gap:8px;border-radius:11px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l2,#e7e8ec);padding:8px;min-height:112px;max-height:60vh;overflow:hidden}
.kanban-col-cards{display:flex;flex-direction:column;gap:8px;flex:1 1 auto;min-height:64px;overflow-y:auto;overscroll-behavior:contain;padding-right:2px}
.kanban-col.drop{border-color:var(--dsw-alias-border-selected,#3b82f6);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 22%,transparent)}
.kanban-colhead{display:flex;align-items:center;gap:6px;font-size:11px;font-weight:600;letter-spacing:.4px;text-transform:uppercase;color:var(--dsw-alias-label-secondary,#5b6069)}
.kanban-dot{width:7px;height:7px;border-radius:50%;flex:0 0 auto}
.kanban-count{margin-left:auto;font-size:10px;font-weight:500;color:var(--dsw-alias-label-tertiary,#8a8f98)}
.kanban-card{border:1px solid var(--dsw-alias-border-l2,#e7e8ec);background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1,#fff));border-radius:10px;padding:8px 9px;cursor:grab;display:flex;flex-direction:column;gap:6px;transition:border-color .12s ease,transform .12s ease}
.kanban-card:hover{border-color:var(--dsw-alias-border-l4,#c3c6cd)}
.kanban-card.dragging{opacity:.55}
.kanban-cardtitle{font-size:12.5px;font-weight:550;line-height:1.35;word-break:break-word}
.kanban-cardbody{font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8f98);line-height:1.35;max-height:34px;overflow:hidden;word-break:break-word}
.kanban-badges{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.kanban-badge{display:inline-flex;align-items:center;gap:3px;font-size:10px;padding:1px 6px;border-radius:99px;border:1px solid var(--dsw-alias-border-l3,#d7d9de);color:var(--dsw-alias-label-tertiary,#8a8f98)}
.kanban-badge.live{color:var(--dsw-alias-state-warn-primary,#d97706);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 45%,transparent)}
.kanban-badge.plan{color:var(--dsw-alias-state-business-primary,#3b82f6);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 45%,transparent)}
.kanban-badge.ok{color:var(--dsw-alias-state-success-primary,#16a34a);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 45%,transparent)}
.kanban-add{display:flex;flex-direction:column;gap:6px}
.kanban-input,.kanban-textarea,.kanban-select{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l3,#d7d9de);border-radius:8px;background:var(--dsw-alias-bg-base,#fff);color:inherit;font:inherit;font-size:12px;padding:6px 8px;outline:none}
.kanban-input:focus,.kanban-textarea:focus,.kanban-select:focus{border-color:var(--dsw-alias-border-selected,#3b82f6)}
.kanban-textarea{resize:vertical;min-height:70px;line-height:1.45}
.kanban-empty{padding:28px 10px;text-align:center;color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:12.5px}
.kanban-overlay{position:fixed;inset:0;background:rgba(0,0,0,.28);z-index:60;display:flex;justify-content:flex-end}
.kanban-drawer{width:min(470px,100%);height:100%;background:var(--dsw-alias-bg-layer-1,#fff);border-left:1px solid var(--dsw-alias-border-l2,#e7e8ec);box-shadow:-18px 0 40px rgba(0,0,0,.14);display:flex;flex-direction:column}
.kanban-drawerhead{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid var(--dsw-alias-border-l2,#e7e8ec)}
.kanban-drawerbody{flex:1;overflow:auto;padding:14px;display:flex;flex-direction:column;gap:12px}
.kanban-field{display:flex;flex-direction:column;gap:5px}
.kanban-label{font-size:10.5px;font-weight:600;letter-spacing:.5px;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#8a8f98)}
.kanban-actions{display:flex;gap:8px;flex-wrap:wrap;padding-top:2px}
.kanban-attachgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(92px,1fr));gap:8px}
.kanban-thumb{position:relative;border:1px solid var(--dsw-alias-border-l2,#e7e8ec);border-radius:9px;overflow:hidden;background:var(--dsw-alias-bg-layer-2,#f7f7f9);aspect-ratio:1/1;display:flex;align-items:center;justify-content:center}
.kanban-thumb img{width:100%;height:100%;object-fit:cover;display:block}
.kanban-thumb .name{font-size:10px;padding:6px;color:var(--dsw-alias-label-secondary,#5b6069);word-break:break-all;text-align:center}
.kanban-thumb .x{position:absolute;top:3px;right:3px;width:18px;height:18px;border-radius:50%;border:none;background:rgba(0,0,0,.55);color:#fff;font-size:11px;line-height:1;cursor:pointer;display:none}
.kanban-thumb:hover .x{display:block}
.kanban-meta{font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8f98);line-height:1.5}
.kanban-activity{display:flex;flex-direction:column;gap:4px;font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8f98)}
.kanban-error{border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 10%,transparent);color:var(--dsw-alias-state-error-primary,#dc2626);border-radius:8px;padding:7px 9px;font-size:12px;margin:0 20px 0}
.kanban-modal{position:fixed;inset:0;background:rgba(0,0,0,.32);z-index:70;display:flex;align-items:center;justify-content:center;padding:20px}
.kanban-dialog{width:min(420px,100%);background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l2,#e7e8ec);border-radius:14px;padding:16px;display:flex;flex-direction:column;gap:12px;box-shadow:0 24px 60px rgba(0,0,0,.24)}
.kanban-dialog h3{margin:0;font-size:14px}
.kanban-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8f98)}
.kanban-busy{opacity:.6;pointer-events:none}
`

    /** Load the panel stylesheet once per page. */
    function ensureStyle() {
      if (document.getElementById('kanban-plugin-style') !== null) return
      const style = document.createElement('style')
      style.id = 'kanban-plugin-style'
      style.textContent = CSS
      document.head.appendChild(style)
    }

    /** JSON request against the board API. */
    async function api(path, init) {
      const response = await fetch('/kanban/api' + path, {
        credentials: 'same-origin',
        ...init,
        headers: {
          ...(init !== undefined && init.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(init !== undefined ? init.headers : undefined),
        },
      })
      const text = await response.text()
      let payload = {}
      try {
        payload = text.length === 0 ? {} : JSON.parse(text)
      } catch {
        payload = {}
      }
      if (!response.ok) throw new Error(payload.error ?? response.status + ' ' + response.statusText)
      return payload
    }

    /** Human byte size. */
    function prettySize(bytes) {
      if (!Number.isFinite(bytes)) return ''
      if (bytes < 1024) return bytes + ' B'
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
      return (bytes / 1024 / 1024).toFixed(1) + ' MB'
    }

    /** Truncate a body to one card line block. */
    function excerpt(body) {
      const text = String(body ?? '').replace(/^#+\s*/gm, '').replace(/\s+/g, ' ').trim()
      return text.length > 130 ? text.slice(0, 130) + '…' : text
    }

    /** Read one File as base64 (no data-URL prefix). */
    function readBase64(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onerror = () => reject(reader.error ?? new Error('could not read ' + file.name))
        reader.onload = () => {
          const result = String(reader.result ?? '')
          const comma = result.indexOf(',')
          resolve(comma < 0 ? result : result.slice(comma + 1))
        }
        reader.readAsDataURL(file)
      })
    }

    /** Small icon: five columns. */
    function BoardIcon() {
      return h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', 'aria-hidden': true },
        h('rect', { x: 2.5, y: 4, width: 4, height: 16, rx: 1.2, stroke: 'currentColor', strokeWidth: 1.5 }),
        h('rect', { x: 8.2, y: 4, width: 4, height: 11, rx: 1.2, stroke: 'currentColor', strokeWidth: 1.5 }),
        h('rect', { x: 13.9, y: 4, width: 4, height: 14, rx: 1.2, stroke: 'currentColor', strokeWidth: 1.5 }),
        h('rect', { x: 19.6, y: 4, width: 1.9, height: 8, rx: .9, stroke: 'currentColor', strokeWidth: 1.5 }))
    }

    /**
     * One card.
     * @param props - task, handlers.
     */
    function TaskCard({ task, onOpen, onDragStart, onDragEnd, dragging }) {
      const attachments = task.attachments ?? []
      const images = attachments.filter(item => String(item.mime ?? '').startsWith('image/')).length
      return h('div', {
        className: 'kanban-card' + (dragging ? ' dragging' : ''),
        draggable: true,
        onDragStart: event => onDragStart(event, task),
        onDragEnd,
        onClick: () => onOpen(task.id),
        role: 'button',
        tabIndex: 0,
        onKeyDown: event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onOpen(task.id)
          }
        },
      },
        h('div', { className: 'kanban-cardtitle' }, task.title),
        excerpt(task.body).length > 0 ? h('div', { className: 'kanban-cardbody' }, excerpt(task.body)) : null,
        h('div', { className: 'kanban-badges' },
          task.plannerSessionId !== undefined ? h('span', { className: 'kanban-badge plan' }, 'plan chat') : null,
          task.workerState === 'running' ? h('span', { className: 'kanban-badge live' }, 'agent running') : null,
          task.workerState === 'failed' ? h('span', { className: 'kanban-badge' }, 'dispatch failed') : null,
          task.workerState === 'done' ? h('span', { className: 'kanban-badge ok' }, 'implemented') : null,
          attachments.length > 0
            ? h('span', { className: 'kanban-badge' }, (images > 0 ? '🖼 ' : '📎 ') + attachments.length)
            : null))
    }

    /**
     * One column of one project row.
     * @param props - column metadata, tasks, and handlers.
     */
    function Column({ column, tasks, onOpen, onDropTask, onAddTask, onDragStart, onDragEnd, draggingId, busy }) {
      const [adding, setAdding] = useState(false)
      const [title, setTitle] = useState('')
      const [hover, setHover] = useState(false)
      const submit = async () => {
        const value = title.trim()
        if (value.length === 0) {
          setAdding(false)
          return
        }
        setTitle('')
        await onAddTask(column.id, value)
      }
      return h('div', {
        className: 'kanban-col' + (hover ? ' drop' : ''),
        onDragOver: event => {
          event.preventDefault()
          if (!hover) setHover(true)
        },
        onDragLeave: () => setHover(false),
        onDrop: event => {
          event.preventDefault()
          setHover(false)
          const id = event.dataTransfer.getData('text/kanban-task') || event.dataTransfer.getData('text/plain')
          if (id.length > 0) onDropTask(id, column.id)
        },
      },
        h('div', { className: 'kanban-colhead' },
          h('span', { className: 'kanban-dot', style: { background: ACCENT[column.id] } }),
          h('span', null, column.label),
          h('span', { className: 'kanban-count' }, String(tasks.length))),
        h('div', { className: 'kanban-col-cards' }, tasks.map(task => h(TaskCard, {
          key: task.id,
          task,
          dragging: draggingId === task.id,
          onOpen,
          onDragStart,
          onDragEnd,
        }))),
        adding
          ? h('div', { className: 'kanban-add' },
            h('textarea', {
              className: 'kanban-textarea',
              autoFocus: true,
              value: title,
              placeholder: 'Task title…',
              onChange: event => setTitle(event.target.value),
              onKeyDown: event => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  void submit()
                }
                if (event.key === 'Escape') {
                  setAdding(false)
                  setTitle('')
                }
              },
              onBlur: () => void submit(),
            }))
          : h('button', {
            className: 'kanban-btn ghost',
            style: { justifyContent: 'flex-start', color: 'var(--dsw-alias-label-tertiary,#8a8f98)' },
            disabled: busy,
            onClick: () => setAdding(true),
          }, '+ Add task'))
    }

    /**
     * New-project dialog.
     * @param props - submit and cancel handlers.
     */
    function NewProjectDialog({ onSubmit, onClose, busy }) {
      const [name, setName] = useState('')
      const [projectPath, setProjectPath] = useState('')
      const submit = () => {
        const value = name.trim()
        if (value.length === 0) return
        onSubmit({ name: value, path: projectPath.trim() })
      }
      return h('div', { className: 'kanban-modal', onClick: onClose },
        h('div', { className: 'kanban-dialog', onClick: event => event.stopPropagation() },
          h('h3', null, 'New project board'),
          h('div', { className: 'kanban-field' },
            h('span', { className: 'kanban-label' }, 'Project name'),
            h('input', {
              className: 'kanban-input',
              autoFocus: true,
              value: name,
              placeholder: 'e.g. Website redesign',
              onChange: event => setName(event.target.value),
              onKeyDown: event => {
                if (event.key === 'Enter') submit()
              },
            })),
          h('div', { className: 'kanban-field' },
            h('span', { className: 'kanban-label' }, 'Project directory (optional)'),
            h('input', {
              className: 'kanban-input',
              value: projectPath,
              placeholder: '/home/user/projects/my-app',
              onChange: event => setProjectPath(event.target.value),
            }),
            h('span', { className: 'kanban-hint' }, 'Agents run in this directory. A matching DSH workspace is used when one exists.')),
          h('div', { className: 'kanban-actions', style: { justifyContent: 'flex-end' } },
            h('button', { className: 'kanban-btn', onClick: onClose }, 'Cancel'),
            h('button', { className: 'kanban-btn primary', disabled: busy, onClick: submit }, 'Create board'))))
    }

    /**
     * Task drawer: plan body, attachments, chats, and lifecycle actions.
     * @param props - task, projects, handlers, session opener.
     */
    function TaskDrawer({ task, project, columns, onClose, onPatch, onDelete, onOpenSession, onUpload, onRemoveAttachment, busy }) {
      const [title, setTitle] = useState(task.title)
      const [body, setBody] = useState(task.body ?? '')
      const [status, setStatus] = useState(task.status)
      const saveTimer = useRef(undefined)
      const fileInput = useRef(null)

      useEffect(() => {
        setTitle(task.title)
        setBody(task.body ?? '')
        setStatus(task.status)
      }, [task.id])

      useEffect(() => () => {
        if (saveTimer.current !== undefined) clearTimeout(saveTimer.current)
      }, [])

      const commit = useCallback((patch, delay) => {
        if (saveTimer.current !== undefined) clearTimeout(saveTimer.current)
        const run = () => {
          saveTimer.current = undefined
          onPatch(task.id, patch)
        }
        if (delay === 0) run()
        else saveTimer.current = setTimeout(run, delay ?? 800)
      }, [task.id, onPatch])

      const attachments = task.attachments ?? []
      const activity = (task.activity ?? []).slice(-6).reverse()

      return h('div', { className: 'kanban-overlay', onClick: onClose },
        h('div', { className: 'kanban-drawer' + (busy ? ' kanban-busy' : ''), onClick: event => event.stopPropagation() },
          h('div', { className: 'kanban-drawerhead' },
            h('span', { className: 'kanban-dot', style: { background: ACCENT[status] } }),
            h('span', { style: { fontSize: 12, fontWeight: 600 } }, project !== undefined ? project.name : 'Task'),
            h('span', { className: 'kanban-spacer' }),
            h('button', { className: 'kanban-btn ghost', onClick: onClose, 'aria-label': 'Close' }, '✕')),
          h('div', { className: 'kanban-drawerbody' },
            h('div', { className: 'kanban-field' },
              h('span', { className: 'kanban-label' }, 'Title'),
              h('input', {
                className: 'kanban-input',
                value: title,
                onChange: event => {
                  setTitle(event.target.value)
                  commit({ title: event.target.value }, 900)
                },
              })),
            h('div', { className: 'kanban-field' },
              h('span', { className: 'kanban-label' }, 'Column'),
              h('select', {
                className: 'kanban-select',
                value: status,
                onChange: event => {
                  const next = event.target.value
                  setStatus(next)
                  commit({ status: next }, 0)
                },
              }, columns.map(column => h('option', { key: column.id, value: column.id }, column.label)))),
            h('div', { className: 'kanban-field' },
              h('span', { className: 'kanban-label' }, 'Plan / task body'),
              h('textarea', {
                className: 'kanban-textarea',
                style: { minHeight: 190 },
                value: body,
                placeholder: 'The planning agent keeps the plan here. You can edit it too.',
                onChange: event => {
                  setBody(event.target.value)
                  commit({ body: event.target.value }, 900)
                },
                onBlur: () => commit({ body }, 0),
              }),
              h('span', { className: 'kanban-hint' }, 'Saved automatically. Agents read this body as the plan.')),
            h('div', { className: 'kanban-field' },
              h('span', { className: 'kanban-label' }, 'Attachments (' + attachments.length + ')'),
              attachments.length > 0
                ? h('div', { className: 'kanban-attachgrid' }, attachments.map(item =>
                  h('div', { key: item.id, className: 'kanban-thumb', title: item.name },
                    String(item.mime ?? '').startsWith('image/')
                      ? h('img', { src: item.url, alt: item.name, onClick: () => window.open(item.url, '_blank') })
                      : h('a', {
                        href: item.url,
                        target: '_blank',
                        rel: 'noreferrer',
                        style: { textDecoration: 'none', color: 'inherit' },
                      }, h('span', { className: 'name' }, item.name + ' · ' + prettySize(item.size))),
                    h('button', {
                      className: 'x',
                      title: 'Remove attachment',
                      onClick: () => onRemoveAttachment(task.id, item.id),
                    }, '✕'))))
                : h('span', { className: 'kanban-hint' }, 'No files yet.'),
              h('div', { className: 'kanban-actions' },
                h('input', {
                  ref: fileInput,
                  type: 'file',
                  multiple: true,
                  style: { display: 'none' },
                  onChange: async event => {
                    const files = Array.from(event.target.files ?? [])
                    event.target.value = ''
                    for (const file of files) await onUpload(task.id, file)
                  },
                }),
                h('button', { className: 'kanban-btn', onClick: () => fileInput.current?.click() }, '+ Add images / PDFs'))),
            h('div', { className: 'kanban-actions' },
              h('button', {
                className: 'kanban-btn',
                onClick: async () => {
                  const result = await onOpenSession(task.id, 'planner')
                  if (result !== undefined && result.sessionId !== undefined) onClose()
                },
              }, task.plannerSessionId === undefined ? 'Start planning chat' : 'Open planning chat'),
              h('button', {
                className: 'kanban-btn primary',
                onClick: async () => {
                  const result = await onOpenSession(task.id, 'worker')
                  if (result !== undefined && result.sessionId !== undefined) onClose()
                },
              }, task.workerSessionId === undefined ? 'Implement now' : 'New implementation chat'),
              h('button', {
                className: 'kanban-btn danger',
                onClick: () => {
                  if (window.confirm('Delete task "' + task.title + '"?')) onDelete(task.id)
                },
              }, 'Delete')),
            h('div', { className: 'kanban-meta' },
              'created ' + new Date(task.createdAt).toLocaleString() + ' · updated ' + new Date(task.updatedAt).toLocaleString(),
              task.workerState !== undefined ? h('div', null, 'worker: ' + task.workerState) : null,
              task.plannerSessionId !== undefined ? h('div', null, 'plan session: ' + task.plannerSessionId.slice(0, 8)) : null,
              task.workerSessionId !== undefined ? h('div', null, 'work session: ' + task.workerSessionId.slice(0, 8)) : null),
            activity.length > 0
              ? h('div', { className: 'kanban-field' },
                h('span', { className: 'kanban-label' }, 'Activity'),
                h('div', { className: 'kanban-activity' }, activity.map((entry, index) =>
                  h('div', { key: String(index) }, new Date(entry.at).toLocaleTimeString() + ' · ' + entry.text))))
              : null)))
    }

    /** The board panel: every project row, the drawer, and the dialogs. */
    function KanbanPanel() {
      const [data, setData] = useState(undefined)
      const [error, setError] = useState(undefined)
      const [selectedId, setSelectedId] = useState(undefined)
      const [draggingId, setDraggingId] = useState(undefined)
      const [creating, setCreating] = useState(false)
      const [busy, setBusy] = useState(false)
      const alive = useRef(true)

      const refresh = useCallback(async () => {
        try {
          const next = await api('/state')
          if (!alive.current) return
          setData(next)
          setError(undefined)
        } catch (failure) {
          if (alive.current) setError(failure instanceof Error ? failure.message : String(failure))
        }
      }, [])

      useEffect(() => {
        alive.current = true
        void refresh()
        const timer = setInterval(() => {
          if (!document.hidden) void refresh()
        }, 3000)
        return () => {
          alive.current = false
          clearInterval(timer)
        }
      }, [refresh])

      const run = useCallback(async (action) => {
        setBusy(true)
        try {
          await action()
          await refresh()
          setError(undefined)
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setBusy(false)
        }
      }, [refresh])

      const patchTask = useCallback((taskId, patch) => {
        void run(async () => {
          await api('/tasks/' + encodeURIComponent(taskId), { method: 'PATCH', body: JSON.stringify(patch) })
        })
      }, [run])

      const createTask = useCallback((projectId, status, title) => {
        void run(async () => {
          await api('/tasks', { method: 'POST', body: JSON.stringify({ projectId, status, title }) })
        })
      }, [run])

      const deleteTask = useCallback((taskId) => {
        setSelectedId(current => current === taskId ? undefined : current)
        void run(async () => {
          await api('/tasks/' + encodeURIComponent(taskId), { method: 'DELETE' })
        })
      }, [run])

      const createProject = useCallback((input) => {
        setCreating(false)
        void run(async () => {
          await api('/projects', { method: 'POST', body: JSON.stringify(input) })
        })
      }, [run])

      const removeProject = useCallback((project, taskCount) => {
        const detail = taskCount === 1 ? ' and its 1 task?' : ' and its ' + String(taskCount) + ' tasks?'
        if (!window.confirm('Delete project board "' + project.name + '"' + detail + ' This cannot be undone.')) return
        void run(async () => {
          await api('/projects/' + encodeURIComponent(project.id) + '?confirm=1', { method: 'DELETE' })
        })
      }, [run])

      const upload = useCallback(async (taskId, file) => {
        setBusy(true)
        try {
          const base64 = await readBase64(file)
          await api('/tasks/' + encodeURIComponent(taskId) + '/attachments', {
            method: 'POST',
            body: JSON.stringify({ name: file.name, mime: file.type, data: base64 }),
          })
          await refresh()
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setBusy(false)
        }
      }, [refresh])

      const removeAttachment = useCallback((taskId, attachmentId) => {
        void run(async () => {
          await api('/tasks/' + encodeURIComponent(taskId) + '/attachments/' + encodeURIComponent(attachmentId), { method: 'DELETE' })
        })
      }, [run])

      const openSession = useCallback(async (taskId, kind) => {
        try {
          const result = kind === 'planner'
            ? await api('/tasks/' + encodeURIComponent(taskId) + '/planner', { method: 'POST', body: '{}' })
            : await api('/tasks/' + encodeURIComponent(taskId) + '/worker', { method: 'POST', body: JSON.stringify({ force: true }) })
          await refresh()
          if (result !== undefined && typeof result.sessionId === 'string') {
            Promise.resolve(window.__DSH_OPEN_SESSION__(result.sessionId)).catch(() => undefined)
          }
          return result
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
          return undefined
        }
      }, [refresh])

      const projects = data !== undefined ? data.projects : []
      const allTasks = data !== undefined ? data.tasks : []
      const columns = data !== undefined ? data.columns : []
      const selected = selectedId !== undefined ? allTasks.find(task => task.id === selectedId) : undefined
      const selectedProject = selected !== undefined ? projects.find(project => project.id === selected.projectId) : undefined

      const byProject = useMemo(() => {
        const table = new Map()
        for (const project of projects) table.set(project.id, [])
        for (const task of allTasks) {
          const list = table.get(task.projectId)
          if (list !== undefined) list.push(task)
        }
        return table
      }, [projects, allTasks])

      const onDragStart = useCallback((event, task) => {
        event.dataTransfer.setData('text/kanban-task', task.id)
        event.dataTransfer.setData('text/plain', task.id)
        event.dataTransfer.effectAllowed = 'move'
        setDraggingId(task.id)
      }, [])
      const onDragEnd = useCallback(() => setDraggingId(undefined), [])
      const onDropTask = useCallback((taskId, status) => {
        setDraggingId(undefined)
        const task = allTasks.find(item => item.id === taskId)
        if (task === undefined || task.status === status) return
        patchTask(taskId, { status })
      }, [allTasks, patchTask])

      return h('div', { className: 'kanban-root' },
        h('div', { className: 'kanban-head' },
          h('span', { style: { display: 'flex', color: 'var(--dsw-alias-label-tertiary,#8a8f98)' } }, h(BoardIcon)),
          h('span', { className: 'kanban-title' }, 'Kanban'),
          h('span', { className: 'kanban-sub' },
            projects.length + (projects.length === 1 ? ' board · ' : ' boards · ') + allTasks.length + (allTasks.length === 1 ? ' task' : ' tasks')),
          h('span', { className: 'kanban-spacer' }),
          h('button', { className: 'kanban-btn', disabled: busy, onClick: () => void refresh() }, 'Refresh'),
          h('button', { className: 'kanban-btn primary', disabled: busy, onClick: () => setCreating(true) }, '+ New project')),
        error !== undefined ? h('div', { className: 'kanban-error' }, error) : null,
        h('div', { className: 'kanban-scroll' },
          projects.length === 0
            ? h('div', { className: 'kanban-empty' },
              h('div', { style: { fontSize: 14, marginBottom: 6, color: 'var(--dsw-alias-label-secondary,#5b6069)' } }, 'No project boards yet'),
              h('div', null, 'Create one, add tasks to Backlog, and chat with a planning agent about each of them.'),
              h('div', null, 'Moving a task to To-do hands it to an implementation agent.'))
            : projects.map(project => {
              const rows = byProject.get(project.id) ?? []
              return h('section', { key: project.id, className: 'kanban-row' },
                h('div', { className: 'kanban-rowhead' },
                  h('span', { className: 'kanban-name' }, project.name),
                  project.path !== undefined ? h('span', { className: 'kanban-path', title: project.path }, project.path) : null,
                  h('span', { className: 'kanban-spacer' }),
                  h('button', { className: 'kanban-btn ghost danger', onClick: () => removeProject(project, rows.length) }, 'Delete board')),
                h('div', { className: 'kanban-cols' }, columns.map(column => h(Column, {
                  key: column.id,
                  column,
                  tasks: rows.filter(task => task.status === column.id),
                  busy,
                  draggingId,
                  onOpen: setSelectedId,
                  onDragStart,
                  onDragEnd,
                  onDropTask,
                  onAddTask: (status, title) => createTask(project.id, status, title),
                }))))
            })),
        selected !== undefined
          ? h(TaskDrawer, {
            task: selected,
            project: selectedProject,
            columns,
            busy,
            onClose: () => setSelectedId(undefined),
            onPatch: patchTask,
            onDelete: deleteTask,
            onOpenSession: openSession,
            onUpload: upload,
            onRemoveAttachment: removeAttachment,
          })
          : null,
        creating
          ? h(NewProjectDialog, { busy, onSubmit: createProject, onClose: () => setCreating(false) })
          : null)
    }

    return {
      inject: ['slots', 'uiWorkspace'],
      apply(ctx) {
        ensureStyle()
        const bridge = {
          open(sessionId) {
            ctx.uiWorkspace.openSession(sessionId)
          },
        }
        // The board opens agent chats through the Workspace navigation service.
        window.__DSH_OPEN_SESSION__ = bridge.open
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, KanbanPanel))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 4,
          label: () => 'Kanban',
        }, BoardIcon))
      },
    }
  },
})
