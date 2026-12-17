(() => {
  const $ = (id) => document.getElementById(id);
  const DONE_KEY = 'campout-nominated';
  let config;

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'text') node.textContent = v;
      else node.setAttribute(k, v);
    }
    for (const c of [].concat(children)) node.append(c);
    return node;
  }

  function show(id) {
    for (const s of ['loading', 'closed', 'form', 'done']) $(s).classList.toggle('hidden', s !== id);
  }

  function renderCategories() {
    const root = $('categories');
    root.innerHTML = '';
    config.categories.forEach((cat, idx) => {
      const card = el('div', { class: 'card' });
      card.append(el('div', { class: 'award-num', text: `Award ${idx + 1} of ${config.categories.length}` }));
      card.append(el('h2', { text: cat.title }));
      if (cat.description) card.append(el('p', { class: 'sub', text: cat.description }));

      for (let i = 0; i < cat.picks; i++) {
        const id = `pick-${cat.id}-${i}`;
        let input;
        if (cat.candidates && cat.candidates.length) {
          input = el('select', { id, 'data-cat': cat.id, required: '' }, [
            el('option', { value: '', text: `Choose nominee ${i + 1}…` }),
            ...cat.candidates.map((c) => el('option', { value: c, text: c })),
          ]);
        } else {
          input = el('input', {
            id, 'data-cat': cat.id, required: '', maxlength: '80',
            placeholder: `${cat.placeholder || 'Full name of nominee'} ${i + 1}`, autocomplete: 'off',
          });
        }
        input.setAttribute('aria-label', `${cat.title} – nominee ${i + 1}`);
        card.append(el('div', { class: 'pick' }, [el('span', { class: 'num', text: String(i + 1) }), input]));
      }
      root.append(card);
    });
  }

  function showError(msg) {
    const e = $('error');
    e.textContent = msg;
    e.classList.remove('hidden');
    e.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  async function init() {
    try {
      const res = await fetch('/api/config');
      config = await res.json();
    } catch {
      $('loading').textContent = 'Could not load the page. Please check your connection and refresh.';
      return;
    }
    document.title = config.siteTitle;
    $('title').textContent = config.siteTitle;
    $('tagline').textContent = config.tagline || '';
    $('intro').textContent = config.intro || '';
    const vf = config.voterFields || {};
    $('nameField').classList.toggle('hidden', !vf.askName);
    if (!vf.askName) $('voterName').removeAttribute('required');
    $('contactLabel').textContent = vf.identifierLabel || 'Email or phone number';
    $('contactHint').textContent = vf.identifierHint || '';

    if (localStorage.getItem(DONE_KEY)) return show('done');
    if (!config.open) return show('closed');
    renderCategories();
    show('form');
  }

  $('form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    $('error').classList.add('hidden');

    const picks = {};
    for (const cat of config.categories) {
      const values = [...document.querySelectorAll(`[data-cat="${cat.id}"]`)].map((i) => i.value.trim());
      if (values.some((v) => !v)) return showError(`Please fill in both nominees for "${cat.title}".`);
      const norm = values.map((v) => v.toLowerCase().replace(/\s+/g, ' '));
      if (new Set(norm).size !== norm.length) return showError(`You picked the same person twice in "${cat.title}".`);
      picks[cat.id] = values;
    }
    const payload = { voterName: $('voterName').value, contact: $('contact').value, picks };
    if (config.voterFields?.askName && payload.voterName.trim().length < 2) return showError('Please enter your name.');
    if (payload.contact.trim().length < 5) return showError('Please enter your email or phone number.');

    const btn = $('submitBtn');
    btn.disabled = true;
    btn.textContent = 'Submitting…';
    try {
      const res = await fetch('/api/nominate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok || res.status === 409) {
        localStorage.setItem(DONE_KEY, '1');
        if (res.status === 409) {
          $('done').querySelector('h2').textContent = 'Already submitted';
          $('done').querySelector('p').textContent = data.error;
        }
        show('done');
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } else {
        showError(data.error || 'Something went wrong. Please try again.');
      }
    } catch {
      showError('Network error. Please check your connection and try again.');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Submit my nominations 🔥';
    }
  });

  init();
})();
