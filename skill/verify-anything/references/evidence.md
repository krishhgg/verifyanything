# Evidence and secrets

Evidence lands in `.verify/runs/<run>/`, which is gitignored. Save screenshots and captures outside the repo, in a temp folder; `record_artifact` (`va attach`) copies them into the run. Anything else you save under `.verify/` is not gitignored.

Evidence can be pushed to GitHub, so `record_artifact` keeps only what it can mask or what a person can check by eye:

- **Images and video** are kept as they are. va cannot read text in them, so never capture a screen that shows a token, a password, or a session cookie.
- **Text** is kept with credentials replaced by `***`: the value after a secret name (in `NAME=value`, JSON, YAML, `=>` pairs, typed declarations such as `apiKey: string = "..."`, and the lists and objects under such a name), Authorization and Cookie headers, password flags such as `-p` and `--password`, URL passwords, private keys, and tokens with a known prefix. The name stays. A quoted value or a list loses only what is inside it; any other value is masked to the end of its line, so the text after it on that line goes too. Masking covers common formats, not every one.
- **Refused:** credential files (`.env` files and their backups, keys, kubeconfig, sign-in files, HAR files, a browser's saved session) and data va cannot mask: archives (a Playwright trace is a zip), databases, packet captures, PDFs, and other binary files. Keep a trace on this machine for debugging, and attach screenshots, video, or a text file with the lines that show the result.

The `publish_evidence` plan says what va masked in each artifact and lists in `unmasked` every one it cannot vouch for: images and video, and text, even where it masked some values, since its rules cover common formats, not every one. It lists `REPORT.md` first when the report quotes program output, the lines where two runs of `va same` differ. Look at each of those yourself before you show the plan, and tell the person what it shows.
