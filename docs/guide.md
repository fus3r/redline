# Guide

- [On the page](#on-the-page)
- [Writing to the file, and undoing it](#writing-to-the-file-and-undoing-it)
- [Notes](#notes)
- [Working with an agent](#working-with-an-agent)
- [Writing rules](#writing-rules)
- [Commands](#commands)
- [Settings and data](#settings-and-data)
- [When something does not work](#when-something-does-not-work)

## On the page

redline shows a small **Edit** button on local pages that are mostly text. It stays away from dashboards, notebooks and index pages. To edit one of those, click the redline icon in the browser's toolbar and choose **Edit this page**, or show redline on every page of the site, or turn it off there.

| Key | What it does |
| --- | --- |
| Ctrl+Shift+E | Start or stop editing |
| Click, or Alt+↓ and Alt+↑ | Open a passage |
| ⌘↩ or Ctrl+Enter | Save the passage and write it to its file |
| ⌘S or Ctrl+S | Save and keep typing. Nothing is written to the file yet |
| Enter | Save. **Apply** then appears beside the words |
| Shift+Enter | New line |
| Esc | Cancel this edit |
| ⌘Z or Ctrl+Z, with Shift to redo | Undo typing. After you leave the passage, undo your last edit, in its file too |
| ⌘⌥M or Ctrl+Alt+M | Leave a note on the selected words or the open passage |
| Ctrl+Shift+L | Open the list of changes |
| ⌘-click or Ctrl+click | Follow a link while editing |

A colored line in the margin marks each change: dotted when it is saved, blue when it is sent, green when it is in the file, amber when it needs you. Point at it to see the original words, undo, or read a reply.

Links, emphasis, images and formulas around the words you change are kept. redline never stores or inserts HTML.

Edits are saved in the browser first, so closing the page or stopping the helper loses nothing. When the site reloads the page, the passage or the note you were writing opens again where you left it.

If the page changes the same words while your edit waits, the margin shows both versions. **Use mine** puts your words into the new text, and **Keep page wording** drops your edit.

A site can keep a part to itself with `data-redline-ignore`, and offer its own switch with `data-redline-toggle`.

## Writing to the file, and undoing it

**Apply** is offered when the words you edited are found, exactly, in one place in the project. The helper reads the file again just before writing, changes only the words you changed, and keeps the line endings and the file's permissions. If the file has changed in the meantime, nothing is written.

When the same words are in several places, a few words are in another row or section by now, or a single word or a number could come from somewhere else, the mark offers **Choose the place** instead. The **Writing desk** opens with each file and line, and **Write here** changes the one you pick.

Some changes are left to you, because writing them could break the file: a new link or new formatting, a line of code in a template, or a title that would become a number.

**Undo** and **Redo** are on the mark in the margin, and in **Writing desk → History** with the full diff. Undo removes that one edit from the file and the page, and keeps everything written since, by you or anyone else. If the same lines have changed, it stops and shows you both versions.

The project does not have to be a Git repository. Undoing an edit after the file has changed again uses the `git` command, if it is installed.

## Notes

Select words while editing, or click **Note**, then pick one:

- **Question**: you want an answer.
- **Change**: you want the source edited.
- **Reword**: you want a proposal, which you accept, edit or decline in the margin.
- **Highlight**: a mark for yourself. It is not sent unless you choose it.

Each note is also kept as a Markdown file in `~/.agents/redline/notes`.

## Working with an agent

`redline install --agents` adds a plugin to Claude Code and to Codex. Restart them afterwards and trust the hook when asked. Any other agent can use the commands below, or the MCP server started by `redline mcp`.

Press **Send** on the page and the agent working in that project gets your edits and notes, each with its file and line. Edits carry your exact words. Its answers and proposals come back in the margin.

You can also start a run from the page: open the list with Ctrl+Shift+L, choose **Notes**, select some and press **Review and run**. A separate page shows the project, the model, the access and the number of runs, and nothing starts until you confirm there. Questions and rewordings run read-only. A **Change** edits the project directly and can be undone as a whole from History. Runs use your own Claude Code or Codex account and its quota.

`redline agents` shows the profiles, kept in `~/.agents/redline/agents.json`. A profile has an `id`, a `label`, a `provider` (`claude` or `codex`), a `model` and an `effort`. Use `null` for the CLI's own default.

## Writing rules

When two or more of your corrections share a pattern, an agent can propose a rule for it, with those corrections as evidence. You approve, edit or decline it in the **Writing desk**, which opens from the toolbar popup or with `redline review`. Agents read only the rules you approved, in every project.

## Commands

| Command | What it does |
| --- | --- |
| `redline install`, `redline uninstall` | Set up, or remove everything except your data |
| `redline doctor` | Check the setup and say how to fix it |
| `redline start`, `stop`, `status` | Control the helper |
| `redline map URL FOLDER` | Say which folder a site is written in, when it is not found by itself |
| `redline open URL` | Edit a local page in a browser without the extension. Edits are saved there, then written with `redline apply` or from the Writing desk. The address works until the helper restarts |
| `redline apply ID` | Write one edit |
| `redline history`, `diff RUN`, `undo RUN`, `redo RUN` | Inspect or reverse what was written |
| `redline review` | Open the Writing desk |
| `redline export` | Print all your edits, notes and rules as JSON |

For agents:

| Command | What it does |
| --- | --- |
| `redline pending --json` | The edits and notes sent for this project, with their place in the source |
| `redline wait --json` | Wait for the next **Send**, then print it |
| `redline done ID`, `redline skip ID --why "…"` | Say what became of a change |
| `redline reply ID "…"` | Answer a note. `--close` ends the conversation |
| `redline suggest ID "…"`, `redline propose URL "old" "new"` | Propose wording in the margin |
| `redline learn`, `redline rule "…" --examples ID ID` | Read this project's corrections (`--everywhere` for all), propose a rule from them |
| `redline rules --json` | The approved rules |

## Settings and data

Edits, notes, rules and history are in `~/.agents/redline`, readable by you only. `redline uninstall --data` deletes them, and leaves any other file in that folder.

| Variable | Default |
| --- | --- |
| `REDLINE_HOME` | `~/.agents/redline` |
| `REDLINE_PORT` | `47410` |
| `REDLINE_NOTES` | `$REDLINE_HOME/notes` |
| `REDLINE_EXTENSION` | the `extension` folder of this copy |

The helper tells the extension where it is with a file in the `extension` folder. To run a second helper beside the first, give it its own `REDLINE_HOME`, `REDLINE_PORT` and a copy of that folder in `REDLINE_EXTENSION`, and load the copy in another Chrome profile.

To update: `git pull`, then `redline stop`, `redline start`, and reload the extension in `chrome://extensions`.

## When something does not work

Start with `redline doctor`.

- **No Edit button.** Reload the page if it was open before the extension was loaded. Then look at the toolbar popup: it says when a page is left alone, and lets you edit it anyway.
- **No Apply button.** Point at the mark in the margin: it says why. The words may be computed by code, come from outside the project, or need a change that redline cannot make safely.
- **"This button was covered or had just moved."** A button that writes or sends waits until it has been in plain view for a third of a second. Press it again.
- **The wrong folder, or none.** The helper looks at the program that serves the page. If the site is served from elsewhere (a container, another machine through a tunnel), or if programs of two projects answer on the same port, use `redline map http://localhost:3000 ~/my-site`.
- **"Another project now answers at this address."** The port has gone to another site since you opened the page. Reload it.
