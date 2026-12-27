// Copy buttons
for (const btn of document.querySelectorAll('[data-copy]')) {
  btn.addEventListener('click', async () => {
    const code = btn.parentElement.querySelector('code');
    try {
      await navigator.clipboard.writeText(code.textContent);
      btn.textContent = 'Copied';
    } catch {
      // no clipboard access (plain http): select the text so Ctrl+C works
      getSelection().selectAllChildren(code);
      btn.textContent = 'Selected, press Ctrl+C';
    }
    setTimeout(() => { btn.textContent = 'Copy command'; }, 2500);
  });
}

// Failover illustration: one VM can be off at a time
const nodes = [...document.querySelectorAll('.node')];
const log = document.getElementById('halog');
if (nodes.length === 3 && log) {
  const pill = (id) => document.querySelector(`.pill[data-id="${id}"]`);
  const slots = nodes.map((n) => n.querySelector('.slots'));
  const buttons = nodes.map((n) => n.querySelector('button'));
  const idle = log.innerHTML;
  const movable = { ingress: 0, api: 1, solo: 2 };
  const always = [
    'Kubernetes API: two of three etcd servers are left. That is still a majority.',
    'Volumes: two of three copies are left (Longhorn).',
  ];
  const story = [
    [
      'Ingress IP: moved to VM 2. Traefik runs on every node.',
      'Postgres: the standby on VM 2 was promoted to primary (CloudNativePG).',
      'App in cluster mode: the pod on VM 3 keeps serving.',
    ],
    [
      'Kubernetes API IP: moved to VM 3 (kube-vip).',
      'Postgres: the primary on VM 1 keeps running, without its standby.',
      'App in cluster mode: both pods are on other VMs.',
    ],
    [
      'App with a single pod: restarts on VM 1. That takes a minute or two.',
      'App in cluster mode: the pod on VM 1 keeps serving.',
      'Postgres: primary and standby are on other VMs.',
    ],
  ];
  const still = matchMedia('(prefers-reduced-motion: reduce)');

  function render(off) {
    const pills = [...document.querySelectorAll('.pill')];
    const before = new Map(pills.map((p) => [p, p.getBoundingClientRect()]));

    for (const [id, home] of Object.entries(movable)) {
      const p = pill(id);
      const moved = home === off;
      slots[moved ? (off + 1) % 3 : home].append(p);
      p.classList.toggle('moved', moved);
    }
    pill('solo').textContent = off === 2 ? 'Single-pod app, restarted' : 'Single-pod app';
    pill('db1').textContent = off === 0 ? 'Postgres, down' : 'Postgres primary';
    pill('db2').textContent = off === 0 ? 'Postgres primary' : off === 1 ? 'Postgres, down' : 'Postgres standby';
    pill('db2').classList.toggle('moved', off === 0);
    pill('app1').textContent = off === 0 ? 'App pod 1, down' : 'App pod 1 of 2';
    pill('app2').textContent = off === 2 ? 'App pod 2, down' : 'App pod 2 of 2';

    nodes.forEach((n, i) => {
      n.toggleAttribute('data-off', i === off);
      buttons[i].setAttribute('aria-pressed', String(i === off));
      buttons[i].textContent = `Switch ${i === off ? 'on' : 'off'} VM ${i + 1}`;
      [...slots[i].children].sort((a, b) => a.dataset.order - b.dataset.order).forEach((c) => slots[i].append(c));
    });

    log.innerHTML = off < 0 ? idle
      : `<p class="logtitle">VM ${off + 1} is off.</p><ul>${[...story[off], ...always].map((t) => `<li>${t}</li>`).join('')}</ul>`;

    if (still.matches) return;
    for (const p of pills) {
      const a = before.get(p);
      const b = p.getBoundingClientRect();
      const dx = a.left - b.left;
      const dy = a.top - b.top;
      if (dx || dy) {
        p.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }],
          { duration: 600, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
      }
    }
  }

  buttons.forEach((b, i) => {
    b.hidden = false;
    b.addEventListener('click', () => render(b.getAttribute('aria-pressed') === 'true' ? -1 : i));
  });
}
