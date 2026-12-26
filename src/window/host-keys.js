// Keys the host keeps for itself, from any view. Everything else goes to VS Code. None while a
// dialog is up: it has the focus, and the keys are its own. Resolves 'next' or 'previous' (switch
// tabs), 'startup' (focus startup controls), 'back' (leave Home), or null for a key the page keeps.
function hostKeyAction(input, { dialogOpen = false, startupVisible = false, viewerFocused = false } = {}) {
  if (input.type !== 'keyDown' || dialogOpen) return null;
  const plain = !input.control && !input.alt && !input.meta && !input.shift;
  if (viewerFocused && input.key === 'Escape' && plain && !input.isAutoRepeat) return 'back';
  if (startupVisible && input.key === 'F6' && plain) return 'startup';
  const ctrlAlt = input.control && input.alt && !input.shift && !input.meta;
  if (ctrlAlt && input.key === 'PageDown') return 'next';
  if (ctrlAlt && input.key === 'PageUp') return 'previous';
  return null;
}

module.exports = { hostKeyAction };
