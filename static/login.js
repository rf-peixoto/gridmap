(() => {
  const bits = +document.body.dataset.bits;
  const status = document.getElementById('login-status');
  const btn = document.getElementById('btn-login');
  async function go() {
    btn.disabled = true;
    status.textContent = 'Checking your browser…';
    try {
      const ch = await (await fetch('/api/login/challenge')).json();
      const counter = await GridPow.solve(ch.challenge, ch.bits, n => { status.textContent = `Checking your browser… (${n})`; });
      const next = new URLSearchParams(location.search).get('next') || '/';
      const res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: document.getElementById('password').value, challenge: ch.challenge, counter, next }) });
      const data = await res.json();
      if (!res.ok) { status.textContent = data.error || 'Sign-in failed.'; btn.disabled = false; return; }
      location.href = data.next || '/';
    } catch (e) {
      status.textContent = 'Could not reach the server.'; btn.disabled = false;
    }
  }
  btn.onclick = go;
  document.getElementById('password').addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
})();
