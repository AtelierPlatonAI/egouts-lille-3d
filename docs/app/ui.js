// DOM interface: French number formatting, search (BAN), manhole card, about panel, toasts.

export const NNBSP = ' '; // narrow no-break space (thousands)
export const NBSP = ' ';

export const TYPE_LABEL = { U: 'Unitaire', EU: 'Eaux usées', EP: 'Eaux pluviales' };
export const TYPE_NETWORK = { U: 'réseau unitaire', EU: 'réseau d\'eaux usées', EP: 'réseau d\'eaux pluviales' };
export const TYPE_COLOR = { U: '#F5A524', EU: '#F0563D', EP: '#3CC4F5' };
export const REPO_URL = 'https://github.com/AtelierPlatonAI/egouts-lille-3d';

const BAN_URLS = [
  'https://api-adresse.data.gouv.fr/search/',
  'https://data.geopf.fr/geocodage/search',
];

// ------------------------------------------------------------------ formatting
function group(intStr) {
  return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, NNBSP);
}

/** French number: decimal comma, narrow no-break space for thousands. */
export function fmtNum(n, decimals = 0) {
  if (!Number.isFinite(n)) return '?';
  const neg = n < 0;
  const s = Math.abs(n).toFixed(decimals);
  const [i, d] = s.split('.');
  return (neg ? '−' : '') + group(i) + (d ? `,${d}` : '');
}

export function fmtM(n, decimals = 1) {
  return `${fmtNum(n, decimals)}${NBSP}m`;
}

export function fmtDist(m) {
  if (m < 10) return fmtM(m, 1);
  if (m < 1000) return fmtM(Math.round(m), 0);
  return `${fmtNum(m / 1000, m < 10000 ? 1 : 0)}${NBSP}km`;
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Mean absolute error (m) from data/validation.json, whatever the exact key layout. */
export function findMae(v) {
  if (!v || typeof v !== 'object') return null;
  const re = /^(mae|mean_abs(olute)?_err(or)?)(_m)?$/i;
  const queue = [v];
  while (queue.length) {
    const o = queue.shift();
    for (const [k, val] of Object.entries(o)) {
      if (re.test(k) && Number.isFinite(val)) return val;
    }
    for (const val of Object.values(o)) if (val && typeof val === 'object' && !Array.isArray(val)) queue.push(val);
  }
  return null;
}

export function estimateLine(mae) {
  return mae !== null && mae !== undefined
    ? `Estimation (altitude IGN + pente minimale). Écart moyen mesuré${NBSP}: <b>≈${NBSP}${fmtM(mae, 1)}</b> (réseau d'eaux pluviales de Saint-Quentin-en-Yvelines, où la profondeur est publiée ; non mesuré à Lille).`
    : `Estimation (altitude IGN + pente minimale), écart en cours de mesure.`;
}

// ------------------------------------------------------------------ section drawing (coupe)
// A vertical section through the manhole, to scale (0 to 4 m, or deeper if needed), with a
// person (1,75 m) standing on the street for scale.
export function sectionSvg(depth, type) {
  const maxM = Math.max(4, Math.ceil(depth));
  const PX = 100 / maxM;
  const G = 48;
  const d = Math.max(0, Math.min(maxM + 0.2, depth));
  const yInv = G + d * PX;
  const col = TYPE_COLOR[type] || TYPE_COLOR.U;
  let ticks = '';
  const step = maxM > 6 ? 2 : 1;
  for (let m = 0; m <= maxM; m++) {
    const y = G + m * PX;
    const long = m % step === 0;
    ticks += `<line class="tick" x1="${long ? 10 : 12}" y1="${y}" x2="16" y2="${y}"/>`;
    if (long) ticks += `<text x="7" y="${y + 3}" text-anchor="end">${m}</text>`;
  }
  let hatch = '';
  for (let x = 22; x < 110; x += 6) {
    if (x > 40 && x < 62) continue;
    hatch += `<line class="hatch" x1="${x}" y1="${G + 1}" x2="${x - 4}" y2="${G + 5}"/>`;
  }
  const pr = 4.6;
  const label = fmtNum(depth, 1);
  const midY = (G + yInv) / 2;
  return `<svg class="section-fig coupe" viewBox="-6 0 118 156" role="img" aria-label="Coupe du regard : radier à ${label} mètres sous le sol, à l'échelle d'une personne">
    <line class="tick" x1="16" y1="${G}" x2="16" y2="${G + maxM * PX}"/>
    ${ticks}
    <g fill="rgba(220,230,242,0.42)" transform="translate(29 ${G}) scale(${(1.75 * PX) / 34}) translate(-29 -34)">
      <circle cx="29" cy="3.6" r="3.4"/>
      <path d="M24.6 8.6 h8.8 l1.8 12.4 h-2.6 l-0.7 13 h-2.9 l-0.6 -11.2 h-0.4 l-0.6 11.2 h-2.9 l-0.7 -13 h-2.6 z"/>
    </g>
    <line class="ground" x1="18" y1="${G}" x2="110" y2="${G}"/>
    ${hatch}
    <rect class="shaft" x="44" y="${G}" width="14" height="${Math.max(0, yInv - G)}"/>
    <circle cx="51" cy="${yInv - pr}" r="${pr}" fill="${col}" fill-opacity="0.9" style="filter: drop-shadow(0 0 4px ${col})"/>
    <line class="dim" x1="68" y1="${G}" x2="68" y2="${yInv}"/>
    <line class="dim" x1="64.5" y1="${G}" x2="71.5" y2="${G}"/>
    <line class="dim" x1="64.5" y1="${yInv}" x2="71.5" y2="${yInv}"/>
    <text class="dim-text" x="74" y="${midY + 3.5}">${label}${NBSP}m</text>
  </svg>`;
}

// ------------------------------------------------------------------ UI controller
export class UI {
  constructor(handlers) {
    this.h = handlers;
    this.$ = (id) => document.getElementById(id);
    this.card = this.$('card');
    this.toastEl = this.$('toast');
    this.input = this.$('search-input');
    this.results = this.$('results');
    this.items = [];
    this.active = -1;
    this.searchCtrl = null;
    this.searchTimer = null;
    this.toastTimer = null;

    this.$('locate').addEventListener('click', () => this.h.onLocate());
    this.$('example').addEventListener('click', () => this.h.onExample());
    this.$('about-btn').addEventListener('click', () => this.openAbout());
    this.$('compass').addEventListener('click', () => this.h.onNorth && this.h.onNorth());
    this.$('street-toggle').addEventListener('click', (e) => {
      const b = e.currentTarget;
      const on = b.getAttribute('aria-pressed') !== 'true';
      b.setAttribute('aria-pressed', String(on));
      this.h.onStreetToggle(on);
    });
    for (const chip of document.querySelectorAll('.chip[data-type]')) {
      chip.addEventListener('click', () => {
        const on = chip.getAttribute('aria-pressed') !== 'true';
        chip.setAttribute('aria-pressed', String(on));
        this.h.onTypeToggle(chip.dataset.type, on);
      });
    }
    this.$('search').addEventListener('submit', (e) => {
      e.preventDefault();
      this.choose(this.active >= 0 ? this.active : 0, true);
    });
    this.input.addEventListener('input', () => this.onInput());
    this.input.addEventListener('keydown', (e) => this.onKey(e));
    this.input.addEventListener('blur', () => setTimeout(() => this.closeResults(), 150));
    this.results.addEventListener('pointerdown', (e) => {
      const li = e.target.closest('li[data-k]');
      if (li) { e.preventDefault(); this.choose(Number(li.dataset.k)); }
    });
  }

  setStats(meta) {
    const el = this.$('brand-stats');
    const n = meta?.counts?.pipes;
    const km = meta?.length_km?.total;
    if (!Number.isFinite(n)) return;
    el.innerHTML = `<span><b>${fmtNum(n)}</b> tronçons</span>`
      + (Number.isFinite(km) ? `<span><b>${fmtNum(km)}</b>${NBSP}km de canalisations</span>` : '');
    el.hidden = false;
  }

  toast(msg, ms = 4200) {
    this.toastEl.textContent = msg;
    this.toastEl.classList.add('show');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.toastEl.classList.remove('show'), ms);
  }

  /** Shows the "Rue en 3D" toggle while the 3D street of the example is near. */
  showStreetToggle(on) {
    const b = this.$('street-toggle');
    if (b.hidden === !on) return;
    b.hidden = !on;
  }

  setBusy(id, on) {
    const b = this.$(id);
    if (on) b.setAttribute('aria-busy', 'true'); else b.removeAttribute('aria-busy');
  }

  // -------------------------------------------------------------- search (BAN)
  onInput() {
    const q = this.input.value.trim();
    clearTimeout(this.searchTimer);
    if (q.length < 3) { this.closeResults(); return; }
    this.searchTimer = setTimeout(() => this.search(q), 260);
  }

  async search(q) {
    if (this.searchCtrl) this.searchCtrl.abort();
    const ctrl = new AbortController();
    this.searchCtrl = ctrl;
    const qs = `?q=${encodeURIComponent(q)}&limit=5&lat=50.63&lon=3.06`;
    let data = null;
    for (const base of BAN_URLS) {
      try {
        const r = await fetch(base + qs, { signal: ctrl.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
        if (r.ok) { data = await r.json(); break; }
      } catch (e) {
        if (ctrl.signal.aborted) return;
      }
    }
    if (ctrl.signal.aborted) return;
    if (!data) { this.renderResults([], 'Recherche d\'adresse indisponible pour le moment.'); return; }
    const items = (data.features || []).map((f) => ({
      label: f.properties.name || f.properties.label,
      context: [f.properties.postcode, f.properties.city].filter(Boolean).join(' '),
      full: f.properties.label,
      x: f.properties.x,
      y: f.properties.y,
      lon: f.geometry.coordinates[0],
      lat: f.geometry.coordinates[1],
    }));
    this.renderResults(items, 'Aucune adresse trouvée.');
  }

  renderResults(items, emptyMsg) {
    this.items = items;
    this.active = items.length ? 0 : -1;
    this.results.innerHTML = items.length
      ? items.map((it, k) => `<li role="option" id="opt-${k}" data-k="${k}" aria-selected="${k === 0}">${escapeHtml(it.label)}<small>${escapeHtml(it.context)}</small></li>`).join('')
      : `<li class="empty" role="option" aria-disabled="true">${escapeHtml(emptyMsg)}</li>`;
    this.results.hidden = false;
    this.input.setAttribute('aria-expanded', 'true');
  }

  closeResults() {
    this.results.hidden = true;
    this.input.setAttribute('aria-expanded', 'false');
  }

  onKey(e) {
    if (this.results.hidden || !this.items.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = this.items.length;
      this.active = (this.active + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      [...this.results.children].forEach((li, k) => li.setAttribute('aria-selected', String(k === this.active)));
      this.input.setAttribute('aria-activedescendant', `opt-${this.active}`);
    } else if (e.key === 'Escape') {
      this.closeResults();
    }
  }

  async choose(k, fromSubmit = false) {
    if (fromSubmit && !this.items.length) {
      const q = this.input.value.trim();
      if (q.length >= 3) await this.search(q);
    }
    const it = this.items[k];
    if (!it) return;
    this.input.value = it.full;
    this.closeResults();
    this.input.blur();
    this.h.onPlace(it);
  }

  // -------------------------------------------------------------- card
  showCard(info, ctx = {}) {
    const type = info.type;
    const dist = ctx.distance;
    const rows = [
      ['Altitude du sol', `${fmtNum(info.g, 2)}${NBSP}m <small>NGF</small>`],
      ['Altitude du radier', `${fmtNum(info.inv, 2)}${NBSP}m <small>NGF</small>`],
    ];
    if (dist) rows.push([escapeHtml(dist.label), fmtDist(dist.m)]);
    const photo = ctx.photo
      ? `<figure class="card-photo"><img src="${escapeHtml(ctx.photo.src)}" alt="La plaque de ce regard, rue du Ballon, sur la photo Panoramax" loading="lazy"><figcaption>${escapeHtml(ctx.photo.credit)}</figcaption></figure>`
      : '';
    this.card.innerHTML = `
      <div class="card-head">
        <div class="card-kicker">Regard
          <span class="type-pill" style="--c:${TYPE_COLOR[type]}"><i></i>${TYPE_LABEL[type] || type}</span>
        </div>
        <button type="button" class="close" aria-label="Fermer la fiche">
          <svg viewBox="0 0 14 14" aria-hidden="true"><path d="M2 2l10 10M12 2 2 12"/></svg>
        </button>
      </div>
      <div class="card-body">
        <div class="card-depth">
          <div class="depth-label">Profondeur estimée${NBSP}:</div>
          <div class="depth-value">≈${NBSP}${fmtNum(info.depth, 1)}<small>${NBSP}m</small></div>
          <p class="depth-hint">sous la chaussée, jusqu'au fond de la canalisation</p>
        </div>
        ${sectionSvg(info.depth, type)}
      </div>
      <dl class="facts">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
      ${info.capped ? `<p class="card-warn">Profondeur plafonnée à ${fmtM(ctx.cap ?? 3, 0)} par la méthode : la canalisation est sans doute plus profonde ici, ou un poste de relèvement existe.</p>` : ''}
      ${photo}
      <p class="card-note">${estimateLine(ctx.mae)}</p>`;
    this.card.hidden = false;
    document.body.classList.add('card-open');
    this.card.querySelector('.close').addEventListener('click', () => this.h.onCloseCard());
  }

  hideCard() {
    this.card.hidden = true;
    this.card.innerHTML = '';
    document.body.classList.remove('card-open');
  }

  // -------------------------------------------------------------- scale bar and compass
  updateScale(mpp, heading) {
    const maxPx = 96;
    const raw = mpp * maxPx;
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const nice = [5, 2, 1].map((k) => k * p).find((v) => v <= raw) || p;
    const px = nice / mpp;
    if (this.lastScale !== nice) {
      this.$('scale-label').textContent = nice >= 1000 ? `${fmtNum(nice / 1000)}${NBSP}km` : `${fmtNum(nice)}${NBSP}m`;
      this.lastScale = nice;
    }
    this.$('scale-line').style.width = `${px.toFixed(1)}px`;
    this.$('compass').firstElementChild.style.transform = `rotate(${(-heading).toFixed(1)}deg)`;
  }

  // -------------------------------------------------------------- about
  fillAbout(meta, validation) {
    const dlg = this.$('about');
    const mae = findMae(validation);
    const p = meta?.params || { COVER_MIN: 1.5, SLOPE_MIN: 0.003, DEPTH_CAP: 3 };
    const date = meta?.generated ? new Date(meta.generated) : null;
    const dateStr = date && !Number.isNaN(date.getTime())
      ? date.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }) : null;
    const srcUrl = (re, fallback) => (meta?.sources || []).find((s) => re.test(s.name || ''))?.url || fallback;
    const sources = [
      ['MEL, réseau d\'assainissement gravitaire (annexe du PLUi)', 'Licence Ouverte', srcUrl(/PLUi|assainissement/i, 'https://data.lillemetropole.fr/')],
      ['IGN, RGE ALTI (altitude du sol)', 'Licence Ouverte 2.0', 'https://geoservices.ign.fr/rgealti'],
      ['IGN, BD TOPO (bâtiments, chargés en direct)', 'Licence Ouverte 2.0', 'https://geoservices.ign.fr/bdtopo'],
      ['Photo Panoramax, Métropole Européenne de Lille', 'Licence Ouverte 2.0', srcUrl(/Panoramax/i, 'https://panoramax.fr/')],
      ['Base Adresse Nationale (recherche d\'adresse)', 'Licence Ouverte 2.0', 'https://adresse.data.gouv.fr/'],
      ['three.js (affichage 3D)', 'Licence MIT', 'https://threejs.org/'],
      ['IBM Plex (polices)', 'SIL Open Font License', 'https://github.com/IBM/plex'],
    ];
    const constMae = validation?.reference_mae_constant_m;
    const constDepth = validation?.reference_constant_depth_m;
    const maeTxt = mae !== null && mae !== undefined
      ? `Testée sur le réseau d'eaux pluviales de Saint-Quentin-en-Yvelines, où la profondeur est publiée : écart moyen mesuré ≈${NBSP}${fmtM(mae, 1)} (non mesuré à Lille).`
        + (Number.isFinite(constMae) && Number.isFinite(constDepth)
          ? ` Une profondeur constante de ${fmtM(constDepth, 1)} fait à peu près aussi bien (≈${NBSP}${fmtM(constMae, 1)}) : la méthode donne surtout l'ordre de grandeur.`
          : '')
      : 'Méthode en cours de test sur un réseau où la profondeur est publiée : écart en cours de mesure.';
    dlg.innerHTML = `<div class="about-inner">
      <div class="about-head">
        <h2 id="about-title">À propos</h2>
        <button type="button" class="close" aria-label="Fermer">
          <svg viewBox="0 0 14 14" aria-hidden="true"><path d="M2 2l10 10M12 2 2 12"/></svg>
        </button>
      </div>
      <p>Les canalisations d'assainissement de la Métropole Européenne de Lille, en 3D, sous la chaussée. Les tracés sont publics ; les profondeurs ne le sont pas : elles sont estimées.</p>
      <p class="warn">Profondeurs estimées. Ne remplace pas les plans du gestionnaire ni la DT-DICT avant des travaux.</p>
      <h3>Méthode</h3>
      <ol>
        <li>Tracé et type des tronçons : MEL, annexe du PLUi. Ni profondeur, ni diamètre, ni regards dans ces données.</li>
        <li>Les regards sont placés aux extrémités des tronçons ; le sens d'écoulement suit l'ordre de dessin (hypothèse).</li>
        <li>Altitude du sol : IGN RGE ALTI, sous chaque regard.</li>
        <li>Radier au moins ${fmtM(p.COVER_MIN, 1)} sous le sol, pente minimale de ${fmtNum(p.SLOPE_MIN * 100, 1)}${NBSP}% vers l'aval, profondeur plafonnée à ${fmtM(p.DEPTH_CAP, 0)}.</li>
        <li>${maeTxt}</li>
      </ol>
      <h3>Sources et licences</h3>
      <ul>${sources.map(([n, l, u]) => `<li><span><a href="${escapeHtml(u)}" target="_blank" rel="noopener noreferrer">${escapeHtml(n)}</a></span><span>${escapeHtml(l)}</span></li>`).join('')}</ul>
      <h3>Vie privée</h3>
      <p>Aucun cookie, aucun traceur. Votre position reste dans votre navigateur. L'adresse tapée part vers la Base Adresse Nationale, la zone affichée vers l'IGN (bâtiments).</p>
      <div class="about-foot">
        <a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">Code source sur GitHub</a>
        <a href="media/egouts-lille.mp4" target="_blank" rel="noopener">Voir la vidéo</a>
        <span>${dateStr ? `Données du ${escapeHtml(dateStr)}` : ''}</span>
      </div>
    </div>`;
    dlg.querySelector('.close').addEventListener('click', () => dlg.close());
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  }

  openAbout() {
    const dlg = this.$('about');
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  }

  // -------------------------------------------------------------- fatal
  showFatal(title, text, { lite = true } = {}) {
    const el = this.$('fatal');
    const url = new URL(location.href);
    url.searchParams.set('lite', '1');
    url.searchParams.delete('full');
    el.innerHTML = `<div class="fatal-box panel">
      <h2>${escapeHtml(title)}</h2>
      <p>${escapeHtml(text)}</p>
      <div class="actions">
        <button type="button" class="btn btn-primary" id="fatal-reload">Recharger</button>
        ${lite ? `<a class="btn" href="${escapeHtml(url.pathname + url.search)}">Mode léger</a>` : ''}
      </div>
    </div>`;
    el.hidden = false;
    el.querySelector('#fatal-reload').addEventListener('click', () => location.reload());
  }
}
