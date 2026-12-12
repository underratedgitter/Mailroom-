import { api, confirmDialog, formatWhen, h, reconcile, setClass, setHidden, setText, state, toast, ui } from './api.mjs';

const ROLE_LABEL = { admin: 'Administrator', editor: 'Editor' };
let editing = null;

function status(el, message, bad = false) {
  setText(el, message);
  setClass(el, 'is-bad', bad);
}

const isAdmin = () => state.setup.authRequired && state.setup.user?.role === 'admin';

/** Shows each account-related card to the people it is for. */
export function applyAccess() {
  const signedIn = state.setup.authRequired && Boolean(state.setup.user);
  setHidden(ui.passwordForm, !signedIn);
  setHidden(ui.teamCard, !isAdmin());
  setHidden(ui.auditCard, !isAdmin());
  if (signedIn) setText(ui.accessText, 'Signed in as ' + state.setup.user.username + ' (' + (ROLE_LABEL[state.setup.user.role] || state.setup.user.role) + ').');
}

function resetTeamForm() {
  editing = null;
  ui.teamName.value = '';
  ui.teamName.readOnly = false;
  ui.teamPass.value = '';
  ui.teamPass.required = true;
  ui.teamRole.value = 'editor';
  setText(ui.teamPassHint, 'At least 10 characters.');
  setText(ui.teamSaveBtn, 'Add account');
  setHidden(ui.teamCancelBtn, true);
}

function editAccount(user) {
  editing = user.username;
  ui.teamName.value = user.username;
  ui.teamName.readOnly = true;
  ui.teamPass.value = '';
  ui.teamPass.required = false;
  ui.teamRole.value = user.role;
  setText(ui.teamPassHint, 'Leave blank to keep the current password.');
  setText(ui.teamSaveBtn, 'Save changes');
  setHidden(ui.teamCancelBtn, false);
  ui.teamName.focus();
}

async function removeAccount(user) {
  const ok = await confirmDialog({
    title: 'Remove ' + user.username + '?',
    body: 'They are signed out immediately and can no longer open Mailroom.',
    confirmLabel: 'Remove account',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('/api/users/delete', { username: user.username });
    toast('Removed ' + user.username, 'ok');
    if (editing === user.username) resetTeamForm();
    await loadTeam();
  } catch (err) {
    status(ui.teamStatus, err.message, true);
  }
}

function renderTeam(users) {
  reconcile(ui.teamBody, users, (user) => user.username,
    () => h('tr', {},
      h('td'),
      h('td'),
      h('td', { class: 'actions' },
        h('button', { type: 'button', class: 'btn btn--sm', dataset: { action: 'edit' } }, 'Edit'),
        h('button', { type: 'button', class: 'btn btn--sm btn--danger-quiet', dataset: { action: 'remove' } }, 'Remove'))),
    (row, user) => {
      const [name, role] = row.children;
      setText(name, user.username + (user.username === state.setup.user?.username ? ' (you)' : ''));
      setText(role, ROLE_LABEL[user.role] || user.role);
      row.users = user;
    });
}

function describe(entry) {
  const parts = Object.entries(entry)
    .filter(([key]) => !['at', 'actor', 'action'].includes(key))
    .map(([key, value]) => key + ': ' + value);
  return [entry.action, ...parts].join(' · ');
}

export async function loadAudit() {
  if (!isAdmin()) return;
  try {
    const { entries } = await api('/api/audit?limit=50');
    setHidden(ui.auditEmpty, entries.length > 0);
    reconcile(ui.auditBody, entries, (entry) => entry.at + entry.action + (entry.jobId || entry.scheduleId || entry.user || entry.to || ''),
      () => h('tr', {}, h('td'), h('td'), h('td')),
      (row, entry) => {
        const [when, who, what] = row.children;
        setText(when, formatWhen(entry.at));
        setText(who, entry.actor || 'system');
        setText(what, describe(entry));
      });
  } catch (err) {
    setText(ui.auditEmpty, 'Could not load the log: ' + err.message);
    setHidden(ui.auditEmpty, false);
  }
}

export async function loadTeam() {
  applyAccess();
  if (!isAdmin()) return;
  try {
    const { users } = await api('/api/users');
    renderTeam(users);
  } catch (err) {
    status(ui.teamStatus, err.message, true);
  }
  await loadAudit();
}

async function saveAccount(event) {
  event.preventDefault();
  ui.teamSaveBtn.disabled = true;
  status(ui.teamStatus, '');
  try {
    const username = ui.teamName.value.trim();
    if (editing) {
      const body = { username: editing, role: ui.teamRole.value };
      if (ui.teamPass.value) body.password = ui.teamPass.value;
      await api('/api/users/update', body);
    } else {
      await api('/api/users', { username, password: ui.teamPass.value, role: ui.teamRole.value });
    }
    toast(editing ? 'Saved ' + editing : 'Added ' + username, 'ok');
    resetTeamForm();
    await loadTeam();
  } catch (err) {
    status(ui.teamStatus, err.message, true);
  } finally {
    ui.teamSaveBtn.disabled = false;
  }
}

async function changePassword(event) {
  event.preventDefault();
  ui.pwBtn.disabled = true;
  status(ui.pwStatus, '');
  try {
    await api('/api/account/password', { current: ui.pwCurrent.value, password: ui.pwNew.value });
    window.location.replace('/login.html');
  } catch (err) {
    status(ui.pwStatus, err.message, true);
    ui.pwBtn.disabled = false;
  }
}

export function initTeam() {
  ui.passwordForm.addEventListener('submit', changePassword);
  ui.teamForm.addEventListener('submit', saveAccount);
  ui.teamCancelBtn.addEventListener('click', resetTeamForm);
  ui.auditRefreshBtn.addEventListener('click', loadAudit);
  ui.teamBody.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    const user = button?.closest('tr')?.users;
    if (!user) return;
    if (button.dataset.action === 'edit') editAccount(user);
    else removeAccount(user);
  });
}
