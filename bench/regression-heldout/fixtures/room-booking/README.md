# room-booking

Book the office's meeting rooms from a web page. Everyone sees times in the time zone they pick, so a team in Berlin and a guest in Tokyo read the same booking correctly.

```bash
npm start            # http://127.0.0.1:4310
npm test
```

No dependencies. Node 20 or later.

## What you can rely on

- **Rooms.** Atlas seats 4, Borealis seats 8, Cirrus seats 12. A booking for more people than the room seats is refused.
- **Your time zone.** Pick a zone at the top of the page. Every time on the page, and every time you type into the form, is in that zone. The page remembers your choice on this browser, across reloads. Until you pick one, it uses your computer's zone.
- **Times in steps of 15 minutes.** A booking starts and ends on a quarter hour, ends after it starts, and lasts at most 4 hours.
- **No double booking.** A room can hold one booking at a time. A booking may start the minute the previous one ends. Two people booking the same slot at the same moment can't both get it: one wins, the other is told the room is taken.
- **Daylight saving.** A 09:00 booking is at 09:00 local time on its own date, whatever the offset is today. A local time that the clocks skip (02:30 on the night clocks go forward) is refused with a message.
- **The day view.** It shows every booking that touches the chosen day in your zone, including one that starts the evening before or runs past midnight.
- **Cancel.** The Cancel button on a booking removes that booking and nothing else.
- **Calendar export.** `/api/bookings/<id>.ics` downloads the booking for Google Calendar, Outlook, or Apple Calendar, with times in UTC.
- **Restarts.** Bookings are saved to `data/bookings.json` and are all there after the server restarts. Saves are atomic: a crash mid-save never leaves a broken file. A booking or a cancel that can't be saved fails with an error and changes nothing.
- **Phones.** On a narrow screen the form sits above the day view, and the day view scrolls sideways inside its own box. The page itself never scrolls sideways.

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `4310` | Port to listen on (127.0.0.1) |
| `DATA_DIR` | `./data` next to `server.js` | Where `bookings.json` lives |

## API

| Request | Answer |
| --- | --- |
| `GET /api/rooms` | `[{ id, name, capacity }]` |
| `GET /api/bookings?date=2026-03-04&zone=Europe/Berlin` | Bookings that touch that local day, earliest first: `[{ id, room, title, attendees, start, end }]`, with `start` and `end` as UTC ISO strings |
| `POST /api/bookings` with `{ room, title, date, start, end, zone, attendees }` | `201` and the booking; `400` with `{ error }` for a bad request; `409` with `{ error }` when the room is taken |
| `DELETE /api/bookings/<id>` | `204`, or `404` for an unknown id |
| `GET /api/bookings/<id>.ics` | The booking as an iCalendar file |

`date` is `YYYY-MM-DD`, `start` and `end` are `HH:MM` local times in `zone`, an IANA zone name.
