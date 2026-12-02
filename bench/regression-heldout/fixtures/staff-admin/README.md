# staff-admin

An admin page for an office's staff list: find people, add them, and edit their details in a form that checks everything before it saves.

```bash
npm start      # http://127.0.0.1:4320
npm test
```

No dependencies. Node 20 or later. A new install starts with 23 example people.

## The list

- **Search** by name or email, ignoring case and accents: `zoe` finds Zoë Adeyemi, `nunez` finds José Núñez.
- **Sort** by clicking a column heading; click again to reverse. Hours sort as numbers (8 before 40). People with the same value are in name order.
- **Pages** of 10. Previous and Next move a page and are off at the ends; the page line says "Page 2 of 3 (23 people)".
- **Export CSV** downloads everyone, sorted by name. Names and notes with commas, quotes, or line breaks stay in their own cells when opened in a spreadsheet. Text that starts with `=`, `+`, `-`, or `@` gets a leading `'`, so a spreadsheet shows it instead of running it as a formula.

## The form

Add person opens an empty form; Edit opens it filled in with everything about that person, including role, manager, and the Active box.

| Field | Rules |
| --- | --- |
| Name | Required, at most 80 characters |
| Email | Required, a real-looking address, and not used by anyone else (`Ann@Example.com` and `ann@example.com` are the same address) |
| Role | Viewer, Editor, or Admin |
| Start date | A real date, not before 2000 |
| Hours per week | A whole number from 1 to 60 |
| Manager | Someone else on the list, or no manager. Nobody manages themselves |
| Active | On or off. Turning it off and saving marks the person inactive |
| Notes | At most 500 characters, with a running count |

- **Every field has a label.** Clicking a label puts the cursor in its field, and screen readers read the label.
- **Errors show next to their field.** When the server refuses a save, each problem appears under its field, the field is marked invalid, and the cursor moves to the first one. Nothing is saved.
- **One save per click.** Save is disabled while a save is in progress.
- **Phones.** On a narrow screen the form takes the full width, and every field and button is on screen. The page never scrolls sideways.

## Saving

People are saved to `data/staff.json` before the server answers, so a change is never lost, even if the server is stopped or restarted a moment later.

## API

| Request | Answer |
| --- | --- |
| `GET /api/staff?q=&sort=name&dir=asc&page=1` | `{ items, total, page, pages, pageSize }` |
| `GET /api/staff/<id>` | One person |
| `POST /api/staff` | `201` and the person, or `422` with `{ errors: { field: message } }` |
| `PUT /api/staff/<id>` | The person after the change, or `422` with `{ errors }` |
| `GET /api/people` | Everyone's `{ id, name }`, for the manager list |
| `GET /api/staff.csv` | The CSV export |

A person is `{ id, name, email, role, startDate, hours, managerId, active, notes }`.

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `4320` | Port to listen on (127.0.0.1) |
| `DATA_FILE` | `data/staff.json` next to `server.js` | Where the staff list is saved |
