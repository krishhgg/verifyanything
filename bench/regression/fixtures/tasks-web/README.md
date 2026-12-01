# Tasks

A small to-do list in the browser. Run `npm start` and open http://localhost:3000 (set `PORT` to change it). Tasks are saved to `data/tasks.json` (set `DATA_FILE` to change it). The data folder is created on first save.

## What it does

- Add a task by typing a title and pressing Enter. Titles are trimmed, and a title that is empty after trimming is rejected.
- Tick a task to mark it done. Ticking again marks it not done. The state survives a page reload and a server restart.
- The filter buttons show All, Active, or Completed tasks.
- The footer shows how many tasks are not done, whatever the filter.
- "Clear completed" appears when at least one task is done, and deletes every done task.
- The x button deletes that task, under any filter.
- Titles are shown as plain text, exactly as typed.

## Tests

`npm test` runs the store tests with Node's built-in test runner.
