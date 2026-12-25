// Accounts apply immediately. Other settings keep their drafts while this tab is open.
function showAccountProfiles(dialog) {
  const tab = document.getElementById('settings-accounts-tab');
  const list = /** @type {HTMLFieldSetElement} */ (document.getElementById('account-list'));
  const error = document.getElementById('account-error');
  tab.hidden = !Array.isArray(dialog.accountProfiles);
  list.replaceChildren();
  list.disabled = false;
  error.hidden = true;
  if (tab.hidden) return;
  const { agentIcon, icon } = createIcons({ document });

  function button(label, click, accessibleName = label) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'button';
    el.textContent = label;
    el.setAttribute('aria-label', accessibleName);
    el.addEventListener('click', click);
    return el;
  }

  /** @param {AccountEdit} change */
  async function save(change, agent) {
    if (list.disabled) return;
    list.disabled = true;
    error.hidden = true;
    try {
      const result = await window.host.settings.editAccountProfile(change);
      if (settingsDialog !== dialog) return;
      if (result.error) throw new Error(result.error);
      dialog.accountProfiles = result.profiles;
      list.disabled = false;
      render(change.action === 'rename' ? change.id : agent);
    } catch (reason) {
      if (settingsDialog !== dialog) return;
      list.disabled = false;
      error.textContent = reason.message;
      error.hidden = false;
      error.scrollIntoView({ block: 'nearest' });
    }
  }

  /** @param {AccountProfile['agent']} agent
   *  @param {HTMLElement} row
   *  @param {AccountProfile} [profile] */
  function edit(agent, row, profile) {
    const label = AGENT_LABELS[agent];
    const cancel = button(t('Cancel'), () => render(profile?.id || agent));
    cancel.classList.add('account-cancel');
    const input = document.createElement('input');
    input.className = 'field';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.maxLength = 40;
    input.placeholder = t('Account name');
    input.value = profile?.name || '';
    input.setAttribute('aria-label', profile
      ? t('Rename {agent} account {name}', { agent: label, name: profile.name })
      : t('New {agent} account name', { agent: label }));
    const submit = button(profile ? t('Save') : t('Add'), () => {
      const name = input.value.trim();
      save(profile ? { action: 'rename', id: profile.id, name } : { action: 'add', agent, name }, agent);
    });
    submit.classList.add('primary');
    submit.disabled = true;
    input.addEventListener('input', () => {
      submit.disabled = !input.value.trim() || input.value.trim() === profile?.name;
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        submit.click();
      }
    });
    row.classList.add('account-editor');
    row.replaceChildren(input, submit, cancel);
    if (profile) {
      const title = t('Remove {agent} account {name}', { agent: label, name: profile.name });
      const remove = button(t('Remove'), () => {
        const warning = document.createElement('span');
        warning.textContent = t('Remove {name}? Its files stay on disk. Choose another account for each affected project.', { name: profile.name });
        const confirm = button(t('Remove'), () => save({ action: 'remove', id: profile.id }, agent), title);
        confirm.classList.add('account-remove');
        row.replaceChildren(warning, confirm, cancel);
        cancel.focus();
      }, title);
      remove.classList.add('account-remove');
      row.append(remove);
    }
    input.focus();
    input.select();
  }

  function render(focus = '') {
    list.replaceChildren();
    error.hidden = true;
    for (const agent of /** @type {const} */ (['claude', 'codex'])) {
      const label = AGENT_LABELS[agent];
      const group = document.createElement('section');
      group.className = 'account-group';
      group.setAttribute('aria-label', label);
      const heading = document.createElement('h4');
      const add = button(t('Add'), () => {
        const row = document.createElement('div');
        row.className = 'account-row';
        group.append(row);
        edit(agent, row);
      }, t('Add {agent} account', { agent: label }));
      add.classList.add('account-add');
      add.prepend(icon('add'));
      heading.append(agentIcon(agent), label, add);
      const standard = document.createElement('div');
      standard.className = 'account-row account-default';
      standard.textContent = t('Default');
      group.append(heading, standard);
      list.append(group);
      if (focus === agent) add.focus();
      for (const profile of dialog.accountProfiles) {
        if (profile.agent !== agent) continue;
        const row = document.createElement('div');
        row.className = 'account-row';
        const rename = button(t('Edit'), () => edit(agent, row, profile), t('Edit {agent} account {name}', { agent: label, name: profile.name }));
        rename.classList.add('account-edit');
        const name = document.createElement('span');
        name.textContent = profile.name;
        row.append(name, rename);
        group.append(row);
        if (focus === profile.id) rename.focus();
      }
    }
  }
  render();
}
