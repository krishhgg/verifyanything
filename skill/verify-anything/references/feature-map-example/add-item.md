# Add an item

A user adds something to their pantry with a name, quantity, and unit. The item appears in the list at once, survives a reload, and a duplicate name merges quantities instead of creating a second row.

## Sub-features

- `add-open` opens the add dialog from each entry point.
- `add-save` saves a new item and shows it in the list.
- `add-merge` adds to an existing item's quantity when the name matches, ignoring case.
- `add-invalid` rejects an empty name or a quantity of zero with an inline message.
- `add-api` creates the same item through the API.

## How to get to it (user POV)

- Choose the `Add item` button in the toolbar.
- Press `a` while focus is not in a text field.
- `POST /api/items` with a JSON body.

## Driving it with Playwright

Preconditions:

- Pantry is healthy at `http://127.0.0.1:5199` and seeded with `Rice` (2 kg).

- **Toolbar entry.** Click `getByRole('button', { name: 'Add item' })`. A dialog named `Add item` opens with focus in the `Name` textbox.
- **Save.** Fill `Name` with `Lentils`, `Quantity` with `500`, choose `g` in `Unit`, click `Save`. The dialog closes and `getByRole('row', { name: /Lentils/ })` shows `500 g`.
- **Persistence.** Reload the page. The `Lentils` row is still there. Then run `sqlite3 "$PANTRY_DB" "select qty, unit from items where name='Lentils'"`, which prints `500|g`.
- **Merge.** Add `rice`, `1`, `kg`. The `Rice` row shows `3 kg` and there is still exactly one `Rice` row.
- **Invalid.** Add an empty name. The textbox has `aria-invalid="true"` and the message `Name is required` is visible; no request is sent.
- **API.** `curl -fsS -X POST localhost:5199/api/items -H 'content-type: application/json' -d '{"name":"Salt","qty":1,"unit":"box"}'` returns status 201 and the item; the list shows `Salt` after a reload.
- **Proof.** After Save, `page.screenshot({ path: shot })` with `shot = path.join(os.tmpdir(), 'add-item-saved.png')`, outside the repo so it is never committed. Then `va attach <shot> --label "Lentils saved" --feature add-save --proves "a new item appears in the list with its quantity"` copies it into the run.

## Gotchas

- The `a` shortcut does nothing while a text field has focus. Click the page heading first.
- The list sorts by name, so a new item is not always the last row. Locate rows by name.
- Units are stored lowercase. `KG` in the form saves as `kg`.
- The preview server caches the build. Rebuild after changing code, or you will drive the old version.
