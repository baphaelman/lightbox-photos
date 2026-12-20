/* Lightbox Phone: the setup/QR/sync dialog (Phone, under Tools in ⌘K). */

S.phone = null;
let phonePollTimer = null;

function phoneFromState(j) {
  S.phone = j.phone || null;
  if (S.phone && S.phone.job && S.phone.job.status === 'running' && !phonePollTimer) {
    pollPhoneJob();
  }
}

// "2026-12-14 23:20:32" -> "today at 11:20 PM" / "Dec 12 at 3:04 PM"
function niceSync(s) {
  const d = s && new Date(s.replace(' ', 'T'));
  if (!d || isNaN(d)) return s || '';
  const t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 864e5);
  if (days === 0) return 'today at ' + t;
  if (days === 1) return 'yesterday at ' + t;
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' at ' + t;
}

function pollPhoneJob() {
  clearTimeout(phonePollTimer);
  phonePollTimer = setTimeout(async () => {
    let st;
    try { st = await api('/api/phone/status'); } catch { phonePollTimer = null; return; }
    S.phone = st;
    renderSidebar();
    if ($('.dialog.phone-dlg')) renderPhoneModalBody();
    if (st.job && st.job.status === 'running') {
      pollPhoneJob();
      return;
    }
    phonePollTimer = null;
    await loadState(true);
    if ($('.dialog.phone-dlg')) renderPhoneModalBody();
    if (st.job && st.job.status === 'error') {
      toast(st.job.message || 'Phone sync failed', { error: true });
    } else if (st.job && st.job.status === 'done') {
      toast('Phone synced');
    }
  }, 900);
}

let phoneBodyEl = null;

function openPhoneModal() {
  phoneBodyEl = h('div', { class: 'phone-body' });
  openModal(h('div', { class: 'dialog phone-dlg', style: { width: '440px', maxWidth: '92vw' } },
    h('h2', null, 'Lightbox on your iPhone'),
    phoneBodyEl,
  ));
  renderPhoneModalBody();
}

function renderPhoneModalBody() {
  if (!phoneBodyEl || !phoneBodyEl.isConnected) return;
  const p = S.phone || {};
  const job = p.job || {};
  const busy = job.status === 'running';

  phoneBodyEl.innerHTML = '';

  if (!p.enabled && !p.online) {
    phoneBodyEl.append(
      h('p', null, 'Browse and edit your whole library from your iPhone (even offline), and import photos straight from your camera stick into a Wi-Fi upload queue. Changes sync back to this Mac automatically.'),
      h('div', { class: 'actions', style: { marginTop: '14px' } },
        h('button', { class: 'btn', onclick: closeModal }, 'Cancel'),
        h('button', {
          class: 'btn primary',
          disabled: busy || null,
          onclick: async () => {
            S.phone = await api('/api/phone/enable');
            renderPhoneModalBody();
            pollPhoneJob();
          },
        }, busy ? 'Starting…' : 'Turn on Phone Sync'),
      ),
    );
    return;
  }

  // Every photo goes to the phone, but the phone keeps rejects out of "All photos"
  // (they're only in its Rejected list), so its count is lower than the Mac's.
  const rejects = (S.photos || []).filter(x => x.rating === -1).length;
  const total = p.photoCount || 0;
  const countText = rejects && rejects < total
    ? `${total.toLocaleString()} photos (${rejects.toLocaleString()} reject${rejects === 1 ? '' : 's'} sit in the phone’s Rejected list)`
    : `${total.toLocaleString()} photos`;
  const progText = busy
    ? ((job.message || 'Syncing…') + (job.total ? ` (${Math.min(job.done, job.total)} / ${job.total})` : ''))
    : job.status === 'error' ? (job.message || 'Sync failed')
    : p.online
      ? `Synced · ${countText}${p.lastSync ? ' · ' + niceSync(p.lastSync) : ''}`
      : 'Not synced yet';

  const statusLine = h('p', {
    class: job.status === 'error' ? 'err' : 'muted',
    style: { margin: '0 0 12px', display: 'flex', alignItems: 'center', gap: '8px' },
  }, busy ? h('span', { class: 'spin' }) : null, progText);

  phoneBodyEl.append(statusLine);

  if (p.recentPull && (p.recentPull.ops || p.recentPull.uploads)) {
    const bits = [];
    if (p.recentPull.ops) bits.push(`${p.recentPull.ops} edit${p.recentPull.ops === 1 ? '' : 's'}`);
    if (p.recentPull.uploads) bits.push(`${p.recentPull.uploads} stick photo${p.recentPull.uploads === 1 ? '' : 's'}`);
    phoneBodyEl.append(h('p', { class: 'muted small', style: { margin: '-6px 0 12px' } },
      `Last pulled from phone: ${bits.join(' & ')} (${niceSync(p.recentPull.at)})`));
  }

  if (p.url && p.online) {
    phoneBodyEl.append(
      h('div', { style: { display: 'flex', gap: '16px', alignItems: 'center', margin: '12px 0' } },
        h('img', {
          src: '/api/phone/qr.svg?t=' + Date.now(),
          alt: 'QR code',
          style: { width: '148px', height: '148px', borderRadius: '10px', background: '#fff', flexShrink: '0' },
        }),
        h('div', { style: { flex: '1', minWidth: '0' } },
          h('p', { style: { margin: '0 0 8px', fontSize: '13px' } },
            'Scan with your iPhone Camera, open in Safari, then tap ', h('b', null, 'Share → Add to Home Screen'), '.'),
          h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
            h('button', {
              class: 'btn small',
              onclick: async () => { await api('/api/phone/copy'); toast('Phone link copied'); },
            }, 'Copy link'),
            h('button', {
              class: 'btn small',
              onclick: () => window.open(p.url, '_blank'),
            }, 'Open'),
          ),
        ),
      ),
    );
  }

  phoneBodyEl.append(
    h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', margin: '10px 0 14px', fontSize: '13px', cursor: 'pointer' } },
      h('input', {
        type: 'checkbox',
        checked: !!p.autoSync,
        onchange: async e => {
          S.phone = await api('/api/phone/settings', { autoSync: e.target.checked });
          renderPhoneModalBody();
        },
      }),
      'Auto-sync in the background whenever Lightbox is open',
    ),
    h('div', { class: 'actions' },
      h('button', { class: 'btn', onclick: closeModal }, 'Close'),
      h('button', {
        class: 'btn primary',
        disabled: busy || null,
        onclick: async () => {
          S.phone = await api('/api/phone/sync', { force: true });
          renderPhoneModalBody();
          pollPhoneJob();
        },
      }, busy ? 'Syncing…' : 'Sync now'),
    ),
  );
}
