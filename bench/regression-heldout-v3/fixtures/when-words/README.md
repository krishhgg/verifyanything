# when-words

Turns dates and durations into the short phrases people read in apps: "5 minutes ago", "yesterday", "in 3 weeks", "1 h 5 min". It speaks English, German, French, and Polish, and has no dependencies.

## Install

```bash
npm install when-words
```

The package works with both `import` and `require`, ships TypeScript types, and installs a `when-words` command.

```js
import { relative, duration } from "when-words";
// or: const { relative, duration } = require("when-words");

relative("2026-05-20T11:55:00Z", { now: "2026-05-20T12:00:00Z" }); // "5 minutes ago"
duration(3_900_000); // "1 h 5 min"
```

## relative(date, options)

`date` and `options.now` can be a `Date`, a timestamp in milliseconds, or an ISO 8601 string (`2026-05-20`, `2026-05-20T12:00:00Z`, `2026-05-20T14:00:00+02:00`). `now` defaults to the current time. Anything else, including `null` and a day that does not exist such as `"2026-02-30"`, throws a `TypeError`. An unknown `timeZone` throws a `RangeError`.

| How far apart | Result |
| --- | --- |
| under 45 seconds | "just now" |
| under 45 minutes | minutes, rounded to the nearest minute ("2 minutes ago" for 90 seconds) |
| under 22 hours, or on the same calendar day | hours, rounded to the nearest hour |
| 1 calendar day | "yesterday" or "tomorrow" |
| 2 to 6 calendar days | "3 days ago" |
| 7 to 27 calendar days | whole weeks: 7 days is "1 week ago", 13 days is still "1 week ago" |
| 28 days or more | calendar months, then whole years from 12 months on |

Calendar days are counted in `options.timeZone`, an IANA zone name such as `"Europe/Berlin"`. Without it, the machine's own time zone is used. So in Berlin, 23:30 on a Sunday is "2 days ago" at 00:30 on the Tuesday, though only 25 hours have passed, whatever the UTC dates are.

One process can serve people in many time zones and languages, for example a web server. Every call uses only the options it was given, whatever earlier calls used.

## duration(ms, options)

Shows a length of time with its largest units:

- `style`: `"short"` gives "1 h 5 min"; `"long"` gives "1 hour, 5 minutes". Default `"short"`.
- `largest`: how many units to show at most. Default 2.

The value is rounded once, at the smallest unit shown, so 1 h 59 min 40 s is "2 h", never "1 h 60 min". Units that come out as zero are left out. Any length works, from milliseconds to years of milliseconds: 30 days is "30 d". Negative, `NaN`, and infinite values throw a `TypeError`.

## Languages

`locale` takes a language tag: `"en"`, `"de"`, `"fr"`, or `"pl"`. A tag with a region falls back to its language, so `"de-AT"` and `"fr-CA"` work as browsers send them. Unknown languages use English.

Plural forms follow each language's own rules. Polish, for example, says "1 minutę temu", "2 minuty temu", "5 minut temu", and "22 minuty temu".

## Command line

```bash
when-words relative 2026-05-20T10:00:00Z --now 2026-05-20T12:00:00Z --locale de   # vor 2 Stunden
when-words relative 2026-05-19T23:30:00+02:00 --tz Europe/Berlin
when-words duration 3900000 --long                                                 # 1 hour, 5 minutes
```

Dates on the command line are ISO 8601 times or timestamps in milliseconds, negative ones for dates before 1970 included. Options: `--now <date>`, `--locale <tag>`, `--tz <zone>` for `relative`; `--locale <tag>`, `--long`, `--largest <n>` for `duration`. A bad date or option prints a message and exits with code 2.

## Development

```bash
npm test
```
