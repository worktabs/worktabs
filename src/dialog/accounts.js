// Named sign-ins are saved independently of the draft on the rest of the Agents page.
function showAccountProfiles(dialog) {
  const section = /** @type {HTMLDetailsElement} */ (document.getElementById('settings-accounts'));
  const list = /** @type {HTMLFieldSetElement} */ (document.getElementById('account-list'));
  const error = document.getElementById('account-error');
  section.open = false;
  section.hidden = !Array.isArray(dialog.accountProfiles);
  list.replaceChildren();
  list.disabled = false;
  error.hidden = true;
  if (section.hidden) return;

  const drafts = new Map();

  /** @param {AccountEdit} change */
  async function save(change) {
    if (list.disabled) return;
    list.disabled = true;
    error.hidden = true;
    try {
      const result = await window.host.settings.editAccountProfile(change);
      if (settingsDialog !== dialog) return;
      if (result.error) throw new Error(result.error);
      drafts.delete(change.action === 'add' ? change.agent : change.id);
      dialog.accountProfiles = result.profiles;
      render();
    } catch (reason) {
      if (settingsDialog !== dialog) return;
      error.textContent = reason.message;
      error.hidden = false;
    } finally {
      if (settingsDialog === dialog) list.disabled = false;
    }
  }

  function button(label, title, click) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'button';
    el.textContent = label;
    el.setAttribute('aria-label', title);
    el.addEventListener('click', click);
    return el;
  }

  /** @param {AccountProfile['agent']} agent
   *  @param {AccountProfile} [profile] */
  function accountRow(agent, profile) {
    const row = document.createElement('div');
    row.className = 'field-row account-row';
    const label = AGENT_LABELS[agent];
    const input = document.createElement('input');
    input.className = 'field';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.maxLength = 40;
    input.placeholder = t('Account name');
    const key = profile?.id || agent;
    input.value = drafts.get(key) ?? profile?.name ?? '';
    input.setAttribute('aria-label', profile
      ? t('Rename {agent} account {name}', { agent: label, name: profile.name })
      : t('New {agent} account name', { agent: label }));
    const submit = button(profile ? t('Rename') : t('Add'), input.getAttribute('aria-label'), () => {
      const name = input.value.trim();
      save(profile ? { action: 'rename', id: profile.id, name } : { action: 'add', agent, name });
    });
    const update = () => { submit.disabled = !input.value.trim() || input.value.trim() === profile?.name; };
    update();
    input.addEventListener('input', () => {
      drafts.set(key, input.value);
      update();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.ctrlKey && !event.isComposing) {
        event.preventDefault();
        submit.click();
      }
    });
    row.append(input, submit);
    if (profile) {
      const remove = button(t('Remove'), t('Remove {agent} account {name}', { agent: label, name: profile.name }), () => {
        const confirm = button(t('Remove'), remove.getAttribute('aria-label'), () => save({ action: 'remove', id: profile.id }));
        const cancel = button(t('Cancel'), t('Cancel'), () => {
          row.replaceChildren(input, submit, remove);
          remove.focus();
        });
        const warning = document.createElement('span');
        warning.textContent = t('Remove {name}? Its files stay on disk. Choose another account for each affected project.', { name: profile.name });
        row.replaceChildren(warning, confirm, cancel);
        cancel.focus();
      });
      row.append(remove);
    }
    list.append(row);
  }

  function render() {
    list.replaceChildren();
    for (const agent of /** @type {const} */ (['claude', 'codex'])) {
      const heading = document.createElement('strong');
      heading.textContent = AGENT_LABELS[agent];
      list.append(heading);
      for (const profile of dialog.accountProfiles) {
        if (profile.agent === agent) accountRow(agent, profile);
      }
      accountRow(agent);
    }
  }
  render();
}
