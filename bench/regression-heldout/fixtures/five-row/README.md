# five-row

A game server for five in a row, a two-player board game: players take turns placing stones on a 15 by 15 board, and the first to line up five wins. Clients (a web page, a phone app, a bot) talk to it over JSON.

```bash
npm start      # http://127.0.0.1:4330
npm test
```

No dependencies. Node 20 or later.

## The rules

- X moves first, then O, then X, and so on. Rows and columns are numbered 0 to 14.
- Five or more of your stones in an unbroken line wins: across, down, or on either diagonal, anywhere on the board, edges included.
- A full board with no line is a draw.
- **Turn clock.** Each move must come within 60 seconds of the previous one (`TURN_SECONDS`). The clock starts when the second player joins and restarts after every move. If it runs out, the player whose turn it was loses (`reason: "timeout"`), even if nobody is asking the server at that moment.

## What clients can rely on

- **Two players per game.** The first to join plays O. Anyone else who tries to join gets `409`.
- **Secret tokens.** Creating or joining a game returns a token. Only that token can move for that player. Tokens never appear in a game's state, so spectators can watch but not play.
- **Moves are checked.** A move out of turn, onto a taken point, off the board, before the second player joins, or after the game ended is refused, and the board is unchanged.
- **One move at a time.** Two moves sent at the same moment for one game are handled one after the other, so a double click can't place two stones.
- **Live updates.** `GET /games/<id>/wait?since=<version>` answers as soon as the game changes (a move, a join, a timeout), or after 25 seconds (`WAIT_SECONDS`) with the game as it is.
- **Restarts.** Games are saved to `data/games/` after every change. After a restart every game continues where it was, turn clocks included: a clock that runs out while the server is back up still ends the game, and waiting clients hear about it.
- **Bad requests don't hurt anyone else.** A request with a broken body gets `400`; the server keeps serving every other game.

## API

| Request | Answer |
| --- | --- |
| `POST /games` | `201` `{ player: "X", token, game }` |
| `POST /games/<id>/join` | `{ player: "O", token, game }`, or `409` when the game has two players |
| `GET /games/<id>` | The game |
| `POST /games/<id>/moves` with `{ token, row, col }` | The game after the move; `400` for a bad row or column, `403` for an unknown token, `409` when the move is not allowed now |
| `GET /games/<id>/wait?since=<version>` | The game, as soon as its `version` is above `since` |

A game is `{ id, board, status, turn, winner, reason, moves, version, deadline }`. `board` is 15 strings of 15 characters, `.` for empty, `X` and `O` for stones. `status` is `waiting`, `playing`, `won`, or `draw`. `reason` is `five` or `timeout` once someone has won. `deadline` is when the player to move runs out of time, as an ISO time. `version` goes up by one with every change.

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `4330` | Port to listen on (127.0.0.1) |
| `DATA_DIR` | `./data` next to `server.js` | Where games are saved |
| `TURN_SECONDS` | `60` | Time allowed per move |
| `WAIT_SECONDS` | `25` | Longest a `wait` request is held open |
