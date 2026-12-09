# Evidence and secrets

Evidence lands in `.verify/runs/<run>/`, which is gitignored. Save screenshots and captures outside the repo, in a temp folder; `record_artifact` (`va attach`) copies them into the run. Anything else you save under `.verify/` is not gitignored.

va seals each run with a key in the person's state folder (`~/.local/state/verifyanything/`, `$XDG_STATE_HOME/verifyanything/` when that is set, or `%LOCALAPPDATA%\verifyanything\` on Windows) and a key in git's folder. A run made by another person, on another machine, or in a copy of the repo at another path does not count as evidence here, and neither does any run once the repo moves to another folder. The seal says where va recorded a run; it does not prove the results in it, since anyone who can act as this person can edit them.

Evidence can be pushed to GitHub, so `record_artifact` keeps only what it can mask or what a person can check by eye:

- **Images and video** are kept as they are. va cannot read text in them, so never capture a screen that shows a token, a password, or a session cookie.
- **Text** is kept with credentials replaced by `***`: the value after a secret name (in `NAME=value`, JSON, YAML, `=>` pairs, typed declarations such as `apiKey: string = "..."`, and the lists and objects under such a name), Authorization and Cookie headers, password flags such as `-p` and `--password`, URL passwords, private keys, and tokens with a known prefix. The name stays. A quoted value or a list loses only what is inside it; any other value is masked to the end of its line, so the text after it on that line goes too. Masking covers common formats, not every one.
- **Refused:** credential files (`.env` files and their backups, keys, kubeconfig, sign-in files, HAR files, a browser's saved session) and data va cannot mask: archives (a Playwright trace is a zip), databases, packet captures, PDFs, and other binary files. Keep a trace on this machine for debugging, and attach screenshots, video, or a text file with the lines that show the result.

The `publish_evidence` plan says what va masked in each artifact and lists in `unmasked` every one it cannot vouch for: images and video, and text, even where it masked some values, since its rules cover common formats, not every one. It lists `REPORT.md` first when the report quotes program output, the lines where two runs of `va same` differ. Look at each of those yourself before you show the plan, and tell the person what it shows.
