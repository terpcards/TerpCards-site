// "Sell me your cards" page: pick up to 10 photos / CSVs and send them to /api/sell.
const SELL = { url: '/api/sell', maxFiles: 10, maxFileBytes: 5 * 1024 * 1024, maxTotalBytes: 15 * 1024 * 1024 };
const OK_EXT = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'csv'];

const form = document.querySelector('[data-sell-form]');
const input = document.querySelector('[data-file-input]');
const list = document.querySelector('[data-file-list]');
const status = document.querySelector('[data-form-status]');
const button = document.querySelector('[data-sell-submit]');
const shownAt = performance.now();
let files = [];

document.querySelector('[data-year]').textContent = new Date().getFullYear();

const setStatus = (state, text) => {
  status.dataset.state = state;
  status.textContent = text;
};
const size = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const extOf = (f) => (f.name.split('.').pop() || '').toLowerCase();

function renderFiles() {
  list.replaceChildren(
    ...files.map((f, i) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'file-name';
      name.textContent = f.name;
      const meta = document.createElement('span');
      meta.className = 'file-size';
      meta.textContent = size(f.size);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'offer-card-clear';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove ${f.name}`);
      remove.addEventListener('click', () => {
        files.splice(i, 1);
        renderFiles();
        setStatus('', '');
      });
      li.append(name, meta, remove);
      return li;
    }),
  );
}

input.addEventListener('change', () => {
  const problems = [];
  for (const f of input.files) {
    if (!OK_EXT.includes(extOf(f))) problems.push(`"${f.name}" isn't a photo or CSV.`);
    else if (f.size > SELL.maxFileBytes) problems.push(`"${f.name}" is over 5 MB.`);
    else if (files.length >= SELL.maxFiles) problems.push(`Only the first ${SELL.maxFiles} files were kept.`);
    else if (files.reduce((n, x) => n + x.size, f.size) > SELL.maxTotalBytes) problems.push(`"${f.name}" would put you over 15 MB total.`);
    else if (!files.some((x) => x.name === f.name && x.size === f.size)) files.push(f);
  }
  input.value = ''; // so the same file can be picked again after removing it
  renderFiles();
  setStatus(problems.length ? 'error' : '', [...new Set(problems)].join(' '));
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const email = form.elements.email.value.trim();
  if (!/^\S+@\S+\.\S+$/.test(email)) {
    setStatus('error', 'Add a valid email address so I can reply to you.');
    form.elements.email.focus();
    return;
  }
  if (!files.length && form.elements.message.value.trim().length < 2) {
    setStatus('error', 'Add a message or attach at least one file.');
    return;
  }

  const data = new FormData();
  for (const key of ['name', 'email', 'message', 'website']) data.append(key, form.elements[key].value);
  data.append('elapsedMs', Math.round(performance.now() - shownAt));
  for (const f of files) data.append('files', f, f.name);

  button.disabled = true;
  button.textContent = 'Sending…';
  setStatus('', files.length ? 'Uploading. This can take a moment on a slow connection.' : '');

  try {
    const res = await fetch(SELL.url, { method: 'POST', headers: { Accept: 'application/json' }, body: data });
    const out = await res.json().catch(() => ({}));
    if (res.ok && out.ok) {
      form.reset();
      files = [];
      renderFiles();
      setStatus('ok', 'Sent. Thanks! I’ll email you back soon.');
    } else if (out.error && res.status !== 503) {
      setStatus('error', out.error);
    } else {
      throw new Error(out.error || `Returned ${res.status}`);
    }
  } catch (err) {
    console.warn('Sell form:', err.message);
    const local = ['', 'localhost', '127.0.0.1', '[::1]'].includes(location.hostname) || location.protocol === 'file:';
    setStatus('error', local
      ? 'The form isn’t connected when the page is opened from a file. Use npm run dev, or try the live site.'
      : 'Your files couldn’t be sent right now. Please try again in a few minutes, or message me on X or Instagram.');
  } finally {
    button.disabled = false;
    button.textContent = 'Send to TerpCards';
  }
});
