// Loaded before the page, so that this listener comes first: redline notes where the owner left the caret before a script can move it.
addEventListener('keydown', event => globalThis.redlineFirst?.(event), true);
