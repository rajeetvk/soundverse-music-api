// The Soundverse dashboard. Plain JavaScript, no build step, no libraries.
//
// How it works: logging in calls POST /v1/dashboard/sessions, which returns a
// short-lived token. Every other call is a normal API request with that token
// as the Bearer key. So the dashboard reads exactly the same data a developer
// gets from the API: usage comes from the credit ledger, keys from /v1/keys.
//
// Safety: data from the API is only ever put on the page with textContent,
// never innerHTML, so a key name like "<script>" shows as text, not code.
'use strict';

const TOKEN = 'soundverse_dashboard_token';
const $ = (id) => document.getElementById(id);

async function api(method, path, body) {
  const headers = {};
  const token = sessionStorage.getItem(TOKEN);
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  if (res.status === 401 && path !== '/v1/dashboard/sessions') {
    // Session expired or was revoked: back to the login form.
    sessionStorage.removeItem(TOKEN);
    show('login');
    throw new Error('Your session has ended. Please log in again.');
  }
  if (!res.ok) throw new Error(data?.error?.message ?? `Request failed (${res.status})`);
  return data;
}

function show(view) {
  $('login-view').hidden = view !== 'login';
  $('signup-view').hidden = view !== 'signup';
  $('app-view').hidden = view !== 'app';
  $('whoami').hidden = view !== 'app';
}

function showError(err) {
  $('error').textContent = err ? String(err.message ?? err) : '';
  $('error').hidden = !err;
}

const when = (iso) => (iso ? new Date(iso).toLocaleString() : '—');

// Adds one table row. Each cell is text, or a DOM node (for buttons).
function addRow(tbody, cells, numericColumns = []) {
  const tr = document.createElement('tr');
  cells.forEach((cell, i) => {
    const td = document.createElement('td');
    if (numericColumns.includes(i)) td.className = 'num';
    if (cell instanceof Node) td.append(cell);
    else td.textContent = cell ?? '—';
    tr.append(td);
  });
  tbody.append(tr);
}

function fill(tableId, rows, emptyText, numericColumns) {
  const tbody = $(tableId).querySelector('tbody');
  tbody.replaceChildren();
  if (rows.length === 0) {
    addRow(tbody, [emptyText]);
    tbody.firstChild.firstChild.colSpan = $(tableId).querySelectorAll('th').length;
    return;
  }
  for (const r of rows) addRow(tbody, r, numericColumns);
}

function keyStatus(k) {
  if (k.revoked_at) return `Revoked ${when(k.revoked_at)}`;
  if (k.expires_at && new Date(k.expires_at) <= new Date()) return `Expired ${when(k.expires_at)}`;
  if (k.expires_at) return `Rotated, works until ${when(k.expires_at)}`;
  return 'Active';
}

// Revoking needs two clicks, so a stray click can't break an integration.
function revokeButton(key) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'danger';
  b.textContent = 'Revoke';
  b.addEventListener('click', async () => {
    if (!b.classList.contains('confirm')) {
      b.classList.add('confirm');
      b.textContent = 'Click again to revoke';
      return;
    }
    b.disabled = true;
    try {
      await api('DELETE', `/v1/keys/${key.id}`);
      await load();
    } catch (err) {
      showError(err);
    }
  });
  return b;
}

async function load() {
  showError(null);
  const [me, usage, ledger, keys, audit] = await Promise.all([
    api('GET', '/v1/me'),
    api('GET', '/v1/usage'),
    api('GET', '/v1/usage/ledger?limit=20'),
    api('GET', '/v1/keys'),
    api('GET', '/v1/audit_events?limit=20'),
  ]);

  $('email').textContent = me.account.email;
  $('verified').textContent = me.account.email_verified ? 'Email verified' : 'Email not verified';
  $('verified').className = `badge ${me.account.email_verified ? 'ok' : 'warn'}`;

  const c = usage.credits;
  $('plan').textContent = `${usage.plan.name} plan · ${usage.plan.monthly_credits} credits a month · resets ${when(usage.period.resets_at)}`;
  $('credits').textContent =
    `${c.used} of ${c.allowance} credits used, ${c.remaining} remaining` + (c.overage > 0 ? ` (plus ${c.overage} overage)` : '');
  const pct = c.allowance > 0 ? Math.min(100, (c.used / c.allowance) * 100) : 0;
  $('meter-fill').style.width = `${pct}%`;
  $('meter-fill').classList.toggle('over', c.overage > 0);

  const keyName = new Map(keys.data.map((k) => [k.id, `${k.name} (${k.prefix}…)`]));
  fill('by-day', usage.by_day.map((d) => [d.date, String(d.credits)]), 'No live usage yet this month', [1]);
  fill(
    'by-key',
    usage.by_key.map((k) => [k.key_id ? (keyName.get(k.key_id) ?? k.key_id) : '(no key)', String(k.credits)]),
    'No live usage yet this month',
    [1],
  );
  fill(
    'ledger',
    ledger.data.map((e) => [when(e.created_at), e.type, String(e.credits), e.license, e.reference_id, String(e.used_after)]),
    'No ledger entries yet',
    [2, 5],
  );
  fill(
    'keys',
    keys.data.map((k) => [
      k.name, k.prefix, k.mode, k.scopes.join(', '), when(k.created_at), when(k.last_used_at), keyStatus(k),
      k.revoked_at ? '' : revokeButton(k),
    ]),
    'No API keys',
  );
  fill(
    'audit',
    audit.data.map((e) => [
      when(e.created_at),
      e.action,
      e.actor_key_id ? `key ${keyName.get(e.actor_key_id) ?? e.actor_key_id.slice(0, 8)}` : e.actor_type,
      e.action === 'dashboard.login' ? 'Dashboard session' : e.target_id ? (keyName.get(e.target_id) ?? e.target_id) : '',
    ]),
    'No audit events',
  );
}

async function logIn(email, password) {
  const session = await api('POST', '/v1/dashboard/sessions', { email, password });
  sessionStorage.setItem(TOKEN, session.token);
  show('app');
  await load();
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = new FormData(event.target);
  try {
    await logIn(form.get('email'), form.get('password'));
    event.target.reset();
  } catch (err) {
    showError(err);
  }
});

// Sign up: POST /v1/accounts (the same call as the quickstart), show the
// first API key once, then log in with the same email and password.
// The key is only put on the page; it is never saved in the browser.
$('signup-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = new FormData(event.target);
  const email = form.get('email');
  const password = form.get('password');
  try {
    const signup = await api('POST', '/v1/accounts', { email, password });
    event.target.reset();
    $('new-key-value').textContent = signup.api_key.key;
    $('new-key').hidden = false;
    await logIn(email, password);
  } catch (err) {
    showError(err);
  }
});

$('copy-key').addEventListener('click', async () => {
  await navigator.clipboard?.writeText($('new-key-value').textContent);
  $('copy-key').textContent = 'Copied';
});

// Once dismissed, the key is gone from the page for good.
$('dismiss-key').addEventListener('click', () => {
  $('new-key-value').textContent = '';
  $('new-key').hidden = true;
});

$('show-signup').addEventListener('click', (event) => {
  event.preventDefault();
  showError(null);
  show('signup');
});
$('show-login').addEventListener('click', (event) => {
  event.preventDefault();
  showError(null);
  show('login');
});

$('logout').addEventListener('click', async () => {
  try {
    await api('DELETE', '/v1/dashboard/sessions/current');
  } catch {
    // Already expired: nothing to revoke.
  }
  sessionStorage.removeItem(TOKEN);
  $('new-key-value').textContent = '';
  $('new-key').hidden = true;
  show('login');
});

if (sessionStorage.getItem(TOKEN)) {
  show('app');
  load().catch(showError);
} else {
  show('login');
}
