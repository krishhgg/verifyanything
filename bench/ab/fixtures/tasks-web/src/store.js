import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function createStore(file) {
  let tasks = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  let nextId = tasks.reduce((max, t) => Math.max(max, t.id), 0) + 1;

  function save() {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(tasks, null, 2));
  }

  return {
    list() {
      return tasks.map((t) => ({ ...t }));
    },
    add(title) {
      const task = { id: nextId++, title, done: false };
      tasks.push(task);
      save();
      return { ...task };
    },
    setDone(id, done) {
      const task = tasks.find((t) => t.id === id);
      if (!task) return undefined;
      task.done = done;
      save();
      return { ...task };
    },
    remove(id) {
      const before = tasks.length;
      tasks = tasks.filter((t) => t.id !== id);
      save();
      return tasks.length !== before;
    },
    clearCompleted() {
      for (let i = 0; i < tasks.length; i++) {
        if (tasks[i].done) tasks.splice(i, 1);
      }
      save();
      return tasks.map((t) => ({ ...t }));
    },
  };
}
