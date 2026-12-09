# Kanban

![Board](docs/board.png)

One board per project, drawn as a row of five columns — **Backlog**, **To-do**, **In progress**, **Done**, **Delivered** — in the Web side panel.

## What it does

- **Boards.** Each project row is a Kanban board. Create a project, give it a name and optionally the directory its agents work in; every column takes cards.
- **Task chats.** Every card can carry two real DSH sessions:
  - a **planning** session, opened from the card, that runs with the full tool set under a planning-mode brief — it investigates, asks you questions, and keeps the plan in the card body through the `kanban_task_update` tool;
  - an **implementation** session, created automatically when the card enters **To-do**.
- **Attachments.** Drop images, PDFs, and any other files on a card; the agent briefs list their on-disk paths so the agent can open them.
- **One implementation per checkout.** Tasks that resolve to the same project directory share a
  lane: approving a second card while the first is running marks it `queued` instead of dispatching,
  and finishing the first starts the next in approval order. A lane held for two hours without a
  result is released as stale. Manual `POST /kanban/api/tasks/:id/dispatch` with `force` bypasses the
  lane on purpose.
- **Pushing is opt-in per project.** `project.push` (set with `PATCH /kanban/api/projects/:id`,
  `{"push": true}`) decides what the implementation brief says: a cleared project commits on a
  `kanban/<task-slug>` branch and pushes it; every other project keeps the branch local and reports
  it on the card. Neither pushes to the default branch, neither opens PRs, neither merges.
- **Approval = move to To-do.** Dragging a card into **To-do** bumps its approval version and dispatches a fresh implementation agent for that task. The implementation session moves the card to **In progress**, does the work, verifies it, and moves it to **Done** with a report appended to the body. **Delivered** is yours to set.
- **Agent tools.** `kanban_task_list`, `kanban_task_get`, and `kanban_task_update` are registered for every agent, but an agent may only edit the task whose planning or implementation session it is — the task is resolved from the caller's session.

## Where state lives

`$DSH_HOME/plugin-data/kanban/board.json` (one atomic snapshot) plus `attachments/<taskId>/` for uploaded files. The HTTP API lives under `/kanban/api` and is read by the side panel; every mutation is a Host call, so a refresh never loses state.

## Columns

| Column | Meaning |
| --- | --- |
| Backlog | ideas; nothing runs |
| To-do | approved; an implementation agent is dispatched here |
| In progress | the implementation agent is working |
| Done | work finished and reported |
| Delivered | shipped / accepted by you |

## Install

```bash
# from this checkout
dsh plugin manager  # or: plugin_manager install_bundle with target=/home/user/kanban-plugin
```

A bundle install writes the profile patch (`- insert: [- id: kanban, name: '@local/kanban-dsh']`), so the board is enabled for every session in that profile. The panel appears in the sidebar as **Kanban**.

![Task drawer](docs/task-drawer.png)

Each board is capped at **60% of the viewport height** (`max-height: 60vh` per column, cards scroll inside their column), so several project rows stay readable without a single board eating the whole panel.

## Layout

| File | What it is |
| --- | --- |
| `index.js` | Host half: the durable board store, the `/kanban/api` HTTP surface, `kanban_*` tools, session creation, and approval dispatch |
| `client.js` | Web half: the `main` panel and its sidebar icon, loaded through `window.__ModuleLoader__` |
| `cordis.patch.yml` | The bundle patch that inserts the host plugin into the profile |
| `test/harness.mjs` | Stub-context test that drives the whole API, tools, and dispatch (`npm test`) |
