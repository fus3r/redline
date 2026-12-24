# redline

Edit your website's text in the browser. redline finds the sentence in your source files and changes it there.

<p align="center">
  <img src="docs/demo.gif" width="830" alt="A local article on the left, its Markdown file on the right. A word is retyped on the page and the same word changes in the file; then a heading.">
</p>

It works on the local preview of sites written in Markdown, MDX, HTML, Astro, JSX, Vue, Svelte, Quarto or Jupyter. There is nothing to add to the site, and no account.

## Install

You need macOS or Linux, Python 3.9 or later, and Chrome 120 or later (or another Chromium browser).

```sh
git clone https://github.com/fus3r/redline ~/redline
~/redline/redline install
```

Then open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose `~/redline/extension`.

## Use

1. Start your site as usual and open a page on `localhost`.
2. Click **Edit** at the bottom right, then click any text and type.
3. Press **⌘↩** (Ctrl+Enter) to write it to the file. **Undo** is on the mark in the margin.

If the same words are in several places, redline does not guess. It shows you the places and you choose.

## Accuracy and speed

redline writes a change only when it finds its exact place. The test in [`tests/roundtrip`](tests/roundtrip) edits every passage of 10 open-source sites, builds the sites again and compares each page with what was asked. Of the 4,035 edits it wrote, 0 were wrong.

On those sites, 76% of the paragraphs take one click, and 13% ask you to choose the place. The rest are left to you. Headings, list items and table cells are shorter, so they ask more often.

In a project of 2,000 files, an edit is found in about 0.1 seconds and written in 0.01, on an Apple Silicon Mac.

## With a coding agent

This part is optional. `redline install --agents` connects Claude Code and Codex. Select words on the page to leave a question or ask for a change, press **Send**, and the agent gets each note with its file and line. Answers and proposed wordings come back in the margin, where you accept, edit or decline them.

## Privacy

redline has no server and no telemetry. The helper answers on `127.0.0.1` only, and the extension runs on local addresses only. If you work with an agent, the notes you send it go through your own Claude Code or Codex account. [Security](SECURITY.md)

[Guide](docs/guide.md): keys, notes, agent runs, writing rules, settings, uninstall. Released under the [MIT license](LICENSE).
