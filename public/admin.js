(() => {
  const $ = (id) => document.getElementById(id);
  let summary = null;
  let submissions = [];
  let timer = null;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString() : '–');

  async function api(path, opts = {}) {
    const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
    if (res.status === 401) { showLogin(); throw new Error('unauthorized'); }
    return res.json();
  }

  function showLogin() {
    clearInterval(timer);
    $('dashView').classList.add('hidden');
    $('loginView').classList.remove('hidden');
    $('password').focus();
  }

  function showDash() {
    $('loginView').classList.add('hidden');
    $('dashView').classList.remove('hidden');
    load();
    clearInterval(timer);
    timer = setInterval(load, 30_000);
  }

  async function load() {
    try {
      [summary, { submissions }] = await Promise.all([
        api('/api/admin/summary'),
        api('/api/admin/submissions'),
      ]);
    } catch { return; }
    renderSummary();
    renderTable();
  }

  function renderSummary() {
    $('statStatus').innerHTML = summary.open
      ? '<span class="pill open">Open</span>'
      : '<span class="pill closed">Closed</span>';
    $('statTotal').textContent = summary.totalSubmissions;
    $('statToday').textContent = summary.submissionsToday;
    $('statLast').textContent = fmtDate(summary.lastSubmissionAt);
    $('toggleBtn').textContent = summary.open ? 'Close nominations' : 'Reopen nominations';

    $('tallies').innerHTML = summary.categories.map((cat) => {
      const list = summary.tallies[cat.id] || [];
      const max = list[0]?.votes || 1;
      const cutoff = list[cat.picks - 1]?.votes ?? 0; // anyone tied with the last top spot is highlighted too
      const leaders = list.filter((t) => t.votes >= cutoff).length;
      const tie = leaders > cat.picks ? ` · <strong style="color:#b45309">tie at ${cutoff} vote${cutoff === 1 ? '' : 's'}</strong>` : '';
      const items = list.map((t, i) => {
        const alts = t.spellings.length > 1 ? `<div class="alt">Also written as: ${t.spellings.slice(1).map(esc).join(', ')}</div>` : '';
        return `<li class="${t.votes >= cutoff ? 'top' : ''}">
          <div class="row"><span><span class="pos">${i + 1}.</span>${esc(t.name)}</span><span>${t.votes}</span></div>
          <div class="bar"><span style="width:${(t.votes / max) * 100}%"></span></div>${alts}
        </li>`;
      }).join('');
      return `<div class="card">
        <h2>${esc(cat.title)}</h2>
        <p class="sub">${list.length} nominee${list.length === 1 ? '' : 's'} · leaders in green${tie}</p>
        <ol class="rank">${items || '<li class="empty">No nominations yet.</li>'}</ol>
      </div>`;
    }).join('');
  }

  function renderTable() {
    const cats = summary.categories;
    $('thead').innerHTML = `<tr><th>#</th><th>Voter</th>${cats.map((c) => `<th>${esc(c.title)}</th>`).join('')}<th>When</th><th></th></tr>`;
    const q = $('search').value.trim().toLowerCase();
    const rows = submissions.filter((s) => {
      if (!q) return true;
      const hay = [s.voterName, s.contact, ...Object.values(s.picks).flat()].join(' ').toLowerCase();
      return hay.includes(q);
    });
    $('count').textContent = `${rows.length} of ${submissions.length}`;
    $('tbody').innerHTML = rows.map((s) => `<tr>
      <td>${s.id}</td>
      <td>${esc(s.voterName || '—')}<br><small>${esc(s.contact)}</small></td>
      ${cats.map((c) => `<td>${(s.picks[c.id] || []).map(esc).join('<br>')}</td>`).join('')}
      <td><small>${esc(fmtDate(s.createdAt))}</small></td>
      <td><button class="danger" data-del="${s.id}">Delete</button></td>
    </tr>`).join('') || `<tr><td colspan="${cats.length + 4}" class="empty">No submissions yet.</td></tr>`;
  }

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('loginError').classList.add('hidden');
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('password').value }),
    });
    if (res.ok) { $('password').value = ''; showDash(); }
    else {
      const data = await res.json().catch(() => ({}));
      $('loginError').textContent = data.error || 'Login failed.';
      $('loginError').classList.remove('hidden');
    }
  });

  $('logoutBtn').addEventListener('click', async () => {
    await fetch('/api/admin/logout', { method: 'POST' });
    showLogin();
  });
  $('refreshBtn').addEventListener('click', load);
  $('search').addEventListener('input', renderTable);

  $('toggleBtn').addEventListener('click', async () => {
    const next = !summary.open;
    if (!confirm(next ? 'Reopen nominations to the public?' : 'Close nominations? People will no longer be able to submit.')) return;
    await api('/api/admin/status', { method: 'POST', body: JSON.stringify({ open: next }) });
    load();
  });

  $('tbody').addEventListener('click', async (e) => {
    const id = e.target.getAttribute('data-del');
    if (!id) return;
    if (!confirm(`Delete submission #${id}? This removes its nominations from the count.`)) return;
    await api(`/api/admin/submissions/${id}`, { method: 'DELETE' });
    load();
  });

  fetch('/api/admin/me').then((r) => (r.ok ? showDash() : showLogin())).catch(showLogin);
})();
