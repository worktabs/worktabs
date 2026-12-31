// What the forms and the Settings pages are built of. extensions.js has its own (extensionNode).

const el = textElementFor(document);

/**
 * @param {string} label
 * @param {(button: HTMLButtonElement) => any} onClick
 * @param {string} [className]
 */
function dialogButton(label, onClick, className = 'button') {
  const button = el('button', className, label);
  button.type = 'button';
  button.addEventListener('click', () => onClick(button));
  return button;
}

/** @param {boolean} [checked] @param {(checked: boolean) => void} [onChange] */
function dialogCheckbox(checked = false, onChange) {
  const box = el('span', 'checkbox');
  const input = el('input');
  input.type = 'checkbox';
  input.checked = checked;
  if (onChange) input.addEventListener('change', () => onChange(input.checked));
  box.innerHTML = '<svg class="check" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.75" /></svg>';
  box.prepend(input);
  return box;
}
