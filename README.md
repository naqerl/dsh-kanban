# Kanban

One board per project, drawn as a row of five columns — **Backlog**, **To-do**, **In progress**, **Done**, **Delivered** — in the Web side panel.

## What it does

- **Boards.** Each project row is a Kanban board. Create a project, give it a name and optionally the directory its agents work in; every column takes cards.
- **Task chats.** Every card can carry two real DSH sessions:
  - a **planning** session, opened from the card, that runs with the full tool set under a planning-mode brief — it investigates, asks you questions, and keeps the plan in the card body through the `kanban_task_update` tool;
  - an **implementation** session, created automatically when the card enters **To-do**.
- **Attachments.** Drop images, PDFs, and any other files on a card; the agent briefs list their on-disk paths so the agent can open them.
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
