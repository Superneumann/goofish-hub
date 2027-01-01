(function () {
  'use strict';

  const FIELDS = ['hubBase', 'workerId', 'egressId', 'workerToken', 'hubToken'];
  const DEFAULT_HUB_BASE = 'http://127.0.0.1:18780';

  const form = document.getElementById('config-form');
  const statusEl = document.getElementById('status');

  function setStatus(text) {
    statusEl.textContent = text;
  }

  function loadConfig() {
    chrome.storage.local.get(FIELDS, function (res) {
      document.getElementById('hubBase').value = res.hubBase || DEFAULT_HUB_BASE;
      document.getElementById('workerId').value = res.workerId || '';
      document.getElementById('egressId').value = res.egressId || '';
      document.getElementById('workerToken').value = res.workerToken || '';
      document.getElementById('hubToken').value = res.hubToken || '';
    });
  }

  function normalizeHubBase(raw) {
    const candidate = String(raw || '').trim().replace(/\/+$/, '');
    if (!candidate) return DEFAULT_HUB_BASE;
    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      return null;
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost')
    ) {
      return null;
    }
    return parsed.origin;
  }

  function saveConfig(event) {
    event.preventDefault();
    const hubBase = normalizeHubBase(document.getElementById('hubBase').value);
    if (!hubBase) {
      setStatus('Hub 地址仅允许本机 127.0.0.1 或 localhost');
      return;
    }
    const next = {
      hubBase,
      workerId: document.getElementById('workerId').value.trim(),
      egressId: document.getElementById('egressId').value.trim(),
      workerToken: document.getElementById('workerToken').value,
      hubToken: document.getElementById('hubToken').value,
    };
    chrome.storage.local.set(next, function () {
      if (chrome.runtime.lastError) {
        setStatus('保存失败，请重试');
        return;
      }
      setStatus('已保存配置');
    });
  }

  form.addEventListener('submit', saveConfig);
  loadConfig();
})();
