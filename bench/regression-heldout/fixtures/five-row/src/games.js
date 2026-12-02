import { randomBytes, randomUUID } from "node:crypto";
import { emptyBoard, isFull, place, SIZE, wins } from "./rules.js";

export class GameError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const other = (p) => (p === "X" ? "O" : "X");

/** What anyone may see of a game. Player tokens are secret and never included. */
export function view(g) {
  return {
    id: g.id,
    board: g.board,
    status: g.status,
    turn: g.status === "playing" ? g.turn : null,
    winner: g.winner,
    reason: g.reason,
    moves: g.moves,
    version: g.version,
    deadline: g.status === "playing" ? new Date(g.deadline).toISOString() : null,
  };
}

/**
 * Games live on disk, one file each, and every change loads the game, changes it, and saves it. Changes to one game
 * run one at a time, so two requests can never both act on the same version.
 */
export class Games {
  constructor(store, { turnMs, waitMs, now = Date.now }) {
    this.store = store;
    this.turnMs = turnMs;
    this.waitMs = waitMs;
    this.now = now;
    this.locks = new Map();
    this.waiters = new Map();
    this.timers = new Map();
  }

  /** Restarts the turn clocks of games that were in play when the server stopped. */
  async resume() {
    for (const id of await this.store.ids()) {
      const g = await this.store.load(id);
      if (g?.status === "playing") this.schedule(g);
    }
  }

  lock(id, fn) {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.locks.set(id, tail);
    tail.then(() => {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    });
    return next;
  }

  async load(id) {
    const g = /^[\w-]{1,64}$/.test(id) ? await this.store.load(id) : null;
    if (!g) throw new GameError(404, "No such game.");
    return g;
  }

  async commit(g) {
    g.version++;
    await this.store.save(g);
    this.notify(g);
    return g;
  }

  notify(g) {
    for (const w of this.waiters.get(g.id) ?? []) w(g);
    this.waiters.delete(g.id);
  }

  schedule(g) {
    clearTimeout(this.timers.get(g.id));
    const t = setTimeout(() => this.lock(g.id, () => this.expire(g.id)).catch(() => {}), Math.max(0, g.deadline - this.now()) + 20);
    t.unref();
    this.timers.set(g.id, t);
  }

  /** Ends the game if the player to move has run out of time. */
  async expire(id) {
    const g = await this.load(id);
    if (g.status === "playing" && this.now() >= g.deadline) {
      g.status = "won";
      g.winner = other(g.turn);
      g.reason = "timeout";
      await this.commit(g);
    }
    return g;
  }

  async create() {
    const g = { id: randomUUID(), board: emptyBoard(), status: "waiting", turn: "X", winner: null, reason: null, moves: 0, version: 1, deadline: null, tokens: { X: randomBytes(16).toString("hex"), O: null } };
    await this.store.save(g);
    return { player: "X", token: g.tokens.X, game: view(g) };
  }

  join(id) {
    return this.lock(id, async () => {
      const g = await this.load(id);
      if (g.tokens.O) throw new GameError(409, "This game already has two players.");
      g.tokens.O = randomBytes(16).toString("hex");
      g.status = "playing";
      g.deadline = this.now() + this.turnMs;
      await this.commit(g);
      this.schedule(g);
      return { player: "O", token: g.tokens.O, game: view(g) };
    });
  }

  get(id) {
    return this.lock(id, async () => view(await this.expire(id)));
  }

  move(id, token, row, col) {
    if (!Number.isInteger(row) || !Number.isInteger(col)) throw new GameError(400, "row and col must be whole numbers.");
    if (row < 0 || row >= SIZE || col < 0 || col >= SIZE) throw new GameError(400, `row and col go from 0 to ${SIZE - 1}.`);
    return this.lock(id, async () => {
      const g = await this.expire(id);
      const player = Object.keys(g.tokens).find((p) => g.tokens[p] && g.tokens[p] === token);
      if (!player) throw new GameError(403, "That token does not belong to a player in this game.");
      if (g.status === "waiting") throw new GameError(409, "Waiting for a second player.");
      if (g.status !== "playing") throw new GameError(409, "The game is over.");
      if (g.turn !== player) throw new GameError(409, "It is not your turn.");
      if (g.board[row][col] !== ".") throw new GameError(409, "That point is taken.");
      g.board = place(g.board, row, col, player);
      g.moves++;
      if (wins(g.board, row, col)) {
        g.status = "won";
        g.winner = player;
        g.reason = "five";
      } else if (isFull(g.board)) {
        g.status = "draw";
      } else {
        g.turn = other(player);
        g.deadline = this.now() + this.turnMs;
      }
      await this.commit(g);
      if (g.status === "playing") this.schedule(g);
      else clearTimeout(this.timers.get(g.id));
      return view(g);
    });
  }

  /** Answers as soon as the game's version passes `since`, or after the wait limit with the game as it is. */
  async wait(id, since) {
    const now = await this.get(id);
    if (now.version > since) return now;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const list = this.waiters.get(id) ?? [];
        this.waiters.set(id, list.filter((w) => w !== done));
        this.get(id).then(resolve, () => resolve(now));
      }, this.waitMs);
      const done = (g) => {
        clearTimeout(timer);
        resolve(view(g));
      };
      this.waiters.set(id, [...(this.waiters.get(id) ?? []), done]);
      // A change may have landed between the read above and this wait: look once more.
      this.store.load(id).then((g) => g && g.version > since && done(g), () => {});
    });
  }
}
