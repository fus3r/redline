# Security

Report a problem privately with **Report a vulnerability** on the repository's Security tab. Please do not open a public issue.

What redline can do on your computer:

- The helper listens on `127.0.0.1` only. Every request that reads or changes something needs a key, and must come from the extension, the `redline` command or redline's own pages. Only you can read the keys, and they change each time the helper starts. The helper sends no CORS header, so other sites can neither call it nor read it.
- The extension runs on local addresses only (`localhost`, `127.0.0.1`, `[::1]`, `*.localhost`). The page never sees a key or a file path.
- The words it writes are the ones you typed, or a proposal that you accepted. redline keeps its own record of your typing: a script on the page can change what you see, but it cannot add words to an edit or a note. A button that writes a file or sends something works only once it has been in plain view for a moment, for a click and for a key alike.
- A file changes only when you ask for it: on the page, with **Write here** in the Writing desk, with `redline apply` in your terminal, or with a **Change** run that you confirm.
- An edit goes only to the project folder behind that page, and only where the words on disk are exactly the ones you edited. Symbolic links, `.git`, very broad folders such as your home, and the usual files that drive tools or agents (`package.json`, `CLAUDE.md`, `SKILL.md` and others) are refused.
- redline itself sends nothing over the network. The agent session you work in reads the notes that you **Send**. When it runs `redline learn` to look for a writing rule, it also reads the corrections you have applied in that project. A run that you start sends the selected notes, and the files it reads, through your own Claude Code or Codex account.
- `redline open` shows a page in a browser that does not have the extension. That view leaves out the page's own scripts. Its address holds a key, so do not share it.
