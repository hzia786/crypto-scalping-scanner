(function () {
  const STORAGE_KEY = 'css_web_settings_v1';

  const $ = (id) => document.getElementById(id);

  function loadSettings() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    } catch {
      return {};
    }
  }

  function saveSettings(obj) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
  }

  function getConfig() {
    return {
      apiBase: ($('cfg-api').value || '').replace(/\/$/, ''),
      maxCoins: Number($('cfg-max').value) || 20,
      minQuoteVolume: Number($('cfg-vol').value) || 10000000,
      minRvol: Number($('cfg-rvol').value) || 1.5,
      minVolatilityRatio: Number($('cfg-vr').value) || 1.2,
      minOiChangePct: Number($('cfg-oi').value) || 2,
      shortlistSize: Number($('cfg-short').value) || 5,
      requireClearDirection: $('cfg-dir').checked,
    };
  }

  function applySettingsToForm(s) {
    if (s.apiBase) $('cfg-api').value = s.apiBase;
    if (s.maxCoins) $('cfg-max').value = s.maxCoins;
    if (s.minQuoteVolume) $('cfg-vol').value = s.minQuoteVolume;
    if (s.minRvol) $('cfg-rvol').value = s.minRvol;
    if (s.minVolatilityRatio) $('cfg-vr').value = s.minVolatilityRatio;
    if (s.minOiChangePct != null) $('cfg-oi').value = s.minOiChangePct;
    if (s.shortlistSize) $('cfg-short').value = s.shortlistSize;
    $('cfg-dir').checked = !!s.requireClearDirection;
  }

  function apiUrl(path, params) {
    const cfg = getConfig();
    if (!cfg.apiBase) {
      throw new Error('Set API base URL in Settings (your Cloudflare Worker URL).');
    }
    const u = new URL(cfg.apiBase + path);
    if (params) {
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
      });
    }
    return u.toString();
  }

  function fmt(n, d = 2) {
    if (n == null || Number.isNaN(Number(n))) return '—';
    return Number(n).toLocaleString(undefined, { maximumFractionDigits: d });
  }

  function renderResults(data) {
    $('st-discovered').textContent = data.totalDiscovered ?? '—';
    $('st-liquid').textContent = data.liquidityPassed ?? '—';
    $('st-analyzed').textContent = data.momentumAnalyzed ?? '—';
    $('st-qualified').textContent = data.qualified ?? '—';
    $('st-duration').textContent = data.durationSeconds != null ? data.durationSeconds + 's' : '—';

    const badge = $('mode-badge');
    if (data.watchlistMode) {
      badge.textContent = 'Watchlist mode';
      badge.className = 'badge watch';
    } else {
      badge.textContent = 'Qualified shortlist';
      badge.className = 'badge live';
    }

    const list = data.shortlist || [];
    const body = $('results-body');
    if (!list.length) {
      body.innerHTML = '<tr><td colspan="11" class="empty">No results. Soften filters or try again.</td></tr>';
      return;
    }

    body.innerHTML = list
      .map((c, i) => {
        const dir = c.direction || 'neutral';
        return `<tr>
          <td>${i + 1}</td>
          <td><strong>${escapeHtml(c.symbol)}</strong></td>
          <td class="dir-${dir}">${dir.toUpperCase()}</td>
          <td class="score">${fmt(c.score, 1)}</td>
          <td>${fmt(c.rvol, 2)}x</td>
          <td>${fmt(c.volatility_ratio, 2)}x</td>
          <td>${fmt(c.oi_change, 2)}%</td>
          <td>${fmt(c.btc_relative_strength, 2)}%</td>
          <td>$${fmt((c.quote_volume || 0) / 1e6, 2)}M</td>
          <td>${fmt(c.price, 6)}</td>
          <td><button class="linkish" data-sym="${escapeHtml(c.symbol)}">Analyze</button></td>
        </tr>`;
      })
      .join('');

    body.querySelectorAll('button[data-sym]').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('coin-symbol').value = btn.getAttribute('data-sym');
        analyzeCoin();
        document.getElementById('coin').scrollIntoView({ behavior: 'smooth' });
      });
    });
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function runScan() {
    const btn = $('btn-scan');
    const status = $('scan-status');
    btn.disabled = true;
    status.textContent = 'Scanning on Cloudflare edge…';

    try {
      const cfg = getConfig();
      const url = apiUrl('/api/scan', {
        maxCoins: cfg.maxCoins,
        minQuoteVolume: cfg.minQuoteVolume,
        minRvol: cfg.minRvol,
        minVolatilityRatio: cfg.minVolatilityRatio,
        minOiChangePct: cfg.minOiChangePct,
        shortlistSize: cfg.shortlistSize,
        requireClearDirection: cfg.requireClearDirection ? 'true' : 'false',
      });
      const res = await fetch(url, { method: 'GET' });
      const data = await res.json();
      if (data.status === 'error') {
        status.textContent = 'Error: ' + (data.message || 'scan failed');
      } else {
        status.textContent = data.message || 'Done';
        renderResults(data);
        if (data.errors && data.errors.length) {
          console.warn('Scan warnings', data.errors);
        }
      }
    } catch (e) {
      status.textContent = 'Error: ' + e.message;
    } finally {
      btn.disabled = false;
    }
  }

  async function analyzeCoin() {
    const symbol = ($('coin-symbol').value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!symbol) return;
    $('coin-out').textContent = 'Loading ' + symbol + '…';
    try {
      const cfg = getConfig();
      const url = apiUrl('/api/coin', {
        symbol,
        minQuoteVolume: cfg.minQuoteVolume,
        minRvol: cfg.minRvol,
        minVolatilityRatio: cfg.minVolatilityRatio,
        minOiChangePct: cfg.minOiChangePct,
        requireClearDirection: cfg.requireClearDirection ? 'true' : 'false',
      });
      const res = await fetch(url);
      const data = await res.json();
      $('coin-out').textContent = JSON.stringify(data, null, 2);
    } catch (e) {
      $('coin-out').textContent = 'Error: ' + e.message;
    }
  }

  // init
  applySettingsToForm(loadSettings());
  $('btn-save').addEventListener('click', () => {
    saveSettings(getConfig());
    $('scan-status').textContent = 'Settings saved locally.';
  });
  $('btn-scan').addEventListener('click', runScan);
  $('btn-coin').addEventListener('click', analyzeCoin);
})();
