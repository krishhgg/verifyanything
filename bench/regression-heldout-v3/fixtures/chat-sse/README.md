# chat-sse

A small live chat room for a team or a class: one web page, one Node server, no database and no dependencies. History is kept in a file.

```bash
npm start
# Chat running at http://127.0.0.1:4180/ (history in chat.jsonl)
```

Settings come from the environment: `PORT` (default 4180) and `CHAT_FILE`, the history file (default `chat.jsonl` in the current folder).

## What people can rely on

**Live.** A message shows up in every open chat page within a couple of seconds, without reloading. Your own message shows once, as soon as it is sent.

**Nothing missed.** If a page loses its connection for a moment (a network blip, a laptop waking up, a proxy dropping the stream or answering with an error), it reconnects on its own and then shows every message sent in the meantime, in order, with none twice. A "Reconnecting…" note shows while it is away.

**Order.** Everyone sees the same messages in the same order, even when several people send at the same moment: on the page, in the history file, and through the API. Every message has its own id.

**History.** Messages are kept in `CHAT_FILE`, one JSON object per line, and survive restarts: stop the server, start it again, and the whole history is there. If the server is killed in the middle of writing a message, that one message is lost and nothing else. The page opens on the latest 50 messages. "Load earlier messages" brings the 50 before those, and so on back to the first message; the button goes away when there is nothing older.

**Your time and language.** Each message shows its time in the viewer's own time zone, formatted the way their browser's language writes times. Messages are grouped under day headings in that time zone: "Today", "Yesterday", or a date.

**Text shows as typed.** A message can be up to 2000 characters (and 256 KiB once encoded, far more than 2000 of the longest emoji need), counted as people count them: an emoji (even one built from several, like a family) or an accented letter (even one typed as a letter plus an accent mark) is one. The page shows how many characters are left near the limit and will not send a longer message. Leading spaces and line breaks are kept. Web links (`http://` and `https://`) become clickable; punctuation that ends a sentence right after a link, in any script, is not part of it. Anything that looks like HTML is shown as text, never run. A very long word, link, or name wraps instead of making the page scroll sideways, on a phone as well as a desktop.

Names can be up to 40 characters, counted the same way. Empty messages, messages of only spaces, and messages without a name are refused with a short note.

## API

- `GET /api/messages?limit=50`: the latest messages, oldest first, as `{ messages, hasMore }`. `limit` is 1 to 100.
- `GET /api/messages?before=<id>&limit=50`: the messages just before message `id`.
- `GET /api/messages?after=<id>`: every message after message `id` (up to 500), for bots and other tools that poll.
- `POST /api/messages` with JSON `{ "author": "Ana", "text": "hello" }`: sends a message. Returns `201` and the message `{ id, author, text, at }`, or `400` with `{ error }`.
- `GET /api/stream?lastEventId=<id>`: a server-sent event stream of the messages after message `id`, then every new one. Each event's id is the message id, so a client that reconnects with a `Last-Event-ID` header gets what it missed; the header wins over the query.

`at` is the time the server received the message, in ISO 8601 UTC.

## Development

```bash
npm test
```
