import { readCmsUser, readGitHubToken } from './github-auth.js';
import { parseTranslationBaseUrl } from './translation-base-url.js';

const CONFIGURATION_PATH = '/api/transfer/admin/translation';
const REQUEST_TIMEOUT_MS = 30000;

const FAILURE_MESSAGES = {
  400: '配置输入有误。请检查完整 Base URL、Key、模型 ID 和调用上限。',
  401: '请先在内容工作台通过 GitHub 登录，再重新加载翻译设置。',
  403: '当前 GitHub 账号没有本站内容仓库的写权限。',
  409: '配置已被更新。请重新加载最新配置后再编辑和保存。',
  429: '调用过于频繁或已达到上限，请稍后重试。',
  502: '模型服务返回异常。请检查已保存的连接、Key 和模型权限。',
  503: '翻译服务尚未就绪。请检查服务端配置和管理员授权。',
  504: '模型服务响应超时，请稍后重试。',
};

function readAuthIdentity() {
  const user = readCmsUser();
  const token = readGitHubToken();
  return {
    token,
    id: user?.id ?? null,
    login: typeof user?.login === 'string' ? user.login : null,
    backendName: typeof user?.backendName === 'string' ? user.backendName : null,
  };
}

function sameAuthIdentity(a, b) {
  return a?.token === b?.token && a?.id === b?.id && a?.login === b?.login && a?.backendName === b?.backendName;
}

function workbenchLoginHref() {
  return window.RSAdminNavigation?.workbenchPath || (window.location.pathname.endsWith('.html') ? '/admin/index.html' : '/admin/');
}

function readConfiguration(value, kind) {
  if (!value || !Number.isSafeInteger(value.revision) || value.revision < 0
    || typeof value.baseUrl !== 'string'
    || typeof value.hasApiKey !== 'boolean' || typeof value.model !== 'string' || value.model.length > 256
    || !Number.isInteger(value.dailyLimit) || value.dailyLimit < 1 || value.dailyLimit > 100000
    || !Number.isInteger(value.minuteLimit) || value.minuteLimit < 1 || value.minuteLimit > 600
    || typeof value.usage?.day !== 'string' || value.usage.day.length > 32
    || !Number.isSafeInteger(value.usage.attempts) || value.usage.attempts < 0) {
    throw new Error('invalid-response');
  }
  // A previously saved invalid address must not lock the administrator out of repairs.
  const needsUrlRepair = value.baseUrl !== '' && !parseTranslationBaseUrl(value.baseUrl);
  if (kind === 'save' && (needsUrlRepair || !value.baseUrl)) throw new Error('invalid-response');
  return {
    needsUrlRepair,
    revision: value.revision,
    baseUrl: value.baseUrl,
    hasApiKey: value.hasApiKey,
    model: value.model,
    dailyLimit: value.dailyLimit,
    minuteLimit: value.minuteLimit,
    usage: { day: value.usage.day, attempts: value.usage.attempts },
  };
}

function mountTranslationSettings() {
  const form = document.querySelector('#translation-form');
  const fields = document.querySelector('#translation-fields');
  const baseUrl = document.querySelector('#translation-base-url');
  const apiKey = document.querySelector('#translation-api-key');
  const model = document.querySelector('#translation-model');
  const modelPicker = document.querySelector('#translation-model-picker');
  const modelCount = document.querySelector('#translation-model-count');
  const modelList = document.querySelector('#translation-model-list');
  const dailyLimit = document.querySelector('#translation-daily-limit');
  const minuteLimit = document.querySelector('#translation-minute-limit');
  const saveButton = document.querySelector('#translation-save');
  const reloadButton = document.querySelector('#translation-reload');
  const modelsButton = document.querySelector('#translation-load-models');
  const modelsReason = document.querySelector('#translation-load-models-reason');
  const status = document.querySelector('#translation-status');
  const loginLink = document.querySelector('#translation-login-link');
  const lifecycle = new AbortController();
  let configuration;
  let pending;
  let editGeneration = 0;
  let needsReload = false;
  let authIdentity = readAuthIdentity();
  let lastAuthStatus = null;

  if (loginLink) loginLink.href = workbenchLoginHref();

  function showStatus(message, error = false, { showLogin = false } = {}) {
    status.textContent = message;
    status.dataset.error = String(error);
    if (loginLink) loginLink.hidden = !showLogin;
  }

  function hasConnectionChanges(address = parseTranslationBaseUrl(baseUrl.value)) {
    return !configuration || address !== configuration.baseUrl || apiKey.value.length > 0;
  }

  function clearModels() {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = '选择模型填入上方输入框';
    modelList.replaceChildren(option);
    if (modelCount) modelCount.textContent = '';
    if (modelPicker) modelPicker.hidden = true;
  }

  function modelsDisabledReason() {
    if (pending) {
      return pending.kind === 'models' ? '正在从已保存连接获取模型…'
        : pending.kind === 'save' ? '正在保存配置，完成后可获取模型。'
        : '正在加载最新配置…';
    }
    if (!configuration) {
      return lastAuthStatus === 401 ? '请先在内容工作台登录 GitHub 并重新加载配置。'
        : lastAuthStatus === 403 ? '当前 GitHub 账号没有本站内容仓库的写权限。'
        : '加载已保存配置后，才可获取可选模型。';
    }
    if (needsReload) return '配置状态已过期，请先点击“重新加载”获取最新配置。';
    if (configuration.needsUrlRepair) return '已保存的 Base URL 无效，请先修正地址并输入新 API Key 保存。';
    if (!configuration.hasApiKey) return '尚未保存可用连接，请先填写 Base URL 和 API Key 并点击“保存配置”。';
    if (hasConnectionChanges()) return '连接地址或 API Key 有未保存改动，请先点击“保存配置”再获取模型。';
    return '';
  }

  function updateControls() {
    const busy = Boolean(pending);
    fields.disabled = busy || !configuration || needsReload;
    saveButton.disabled = busy || !configuration || needsReload;
    reloadButton.disabled = busy;
    const connectionDirty = hasConnectionChanges();
    modelsButton.disabled = busy || !configuration?.hasApiKey || configuration.needsUrlRepair || needsReload || connectionDirty;
    if (!configuration?.hasApiKey || configuration.needsUrlRepair || needsReload || connectionDirty) clearModels();
    modelList.disabled = modelsButton.disabled || modelList.options.length < 2;
    if (modelPicker) modelPicker.hidden = modelList.options.length < 2;
    if (modelsReason) {
      const reason = modelsDisabledReason();
      modelsReason.textContent = reason;
      modelsReason.hidden = !reason;
    }
    form.setAttribute('aria-busy', String(busy));
  }

  function clearDisplay(authStatus = null) {
    configuration = undefined;
    needsReload = false;
    baseUrl.value = '';
    apiKey.value = '';
    model.value = '';
    document.querySelector('#translation-revision').textContent = '尚未加载';
    document.querySelector('#translation-key-state').textContent = '尚未加载';
    document.querySelector('#translation-current-model').textContent = authStatus === 401 ? '等待登录' : authStatus === 403 ? '无管理权限' : '尚未加载';
    document.querySelector('#translation-usage-day').textContent = '—';
    document.querySelector('#translation-usage-attempts').textContent = '—';
    clearModels();
  }

  function displayConfiguration(value) {
    configuration = value;
    needsReload = false;
    lastAuthStatus = null;
    baseUrl.value = value.baseUrl;
    apiKey.value = '';
    model.value = value.model;
    dailyLimit.value = String(value.dailyLimit);
    minuteLimit.value = String(value.minuteLimit);
    document.querySelector('#translation-revision').textContent = `版本 ${value.revision}`;
    document.querySelector('#translation-key-state').textContent = value.hasApiKey ? '已配置' : '尚未配置';
    document.querySelector('#translation-current-model').textContent = value.model || '尚未设置模型';
    document.querySelector('#translation-usage-day').textContent = value.usage.day || '—';
    document.querySelector('#translation-usage-attempts').textContent = new Intl.NumberFormat('zh-CN').format(value.usage.attempts);
    clearModels();
  }

  async function request(kind, method, path, body) {
    if (pending || lifecycle.signal.aborted) return;
    const operation = { kind, controller: new AbortController(), timedOut: false };
    const generation = editGeneration;
    const revision = configuration?.revision;
    const requestIdentity = readAuthIdentity();
    authIdentity = requestIdentity;
    pending = operation;
    updateControls();
    showStatus(kind === 'models' ? '正在获取已保存连接的模型…' : kind === 'save' ? '正在保存配置…' : '正在加载配置…');
    operation.timeout = setTimeout(() => {
      operation.timedOut = true;
      operation.controller.abort();
    }, REQUEST_TIMEOUT_MS);
    try {
      const token = requestIdentity.token;
      if (!token) throw Object.assign(new Error('github-login-required'), { status: 401 });
      const response = await fetch(path, {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: operation.controller.signal,
      });
      if (!response.ok) {
        response.body?.cancel().catch(() => {});
        throw Object.assign(new Error('request-failed'), { status: response.status });
      }
      const result = await response.json();
      if (lifecycle.signal.aborted || pending !== operation) return;
      if (!sameAuthIdentity(readAuthIdentity(), requestIdentity)) throw Object.assign(new Error('github-login-changed'), { status: 401 });
      if (generation !== editGeneration) {
        if (kind !== 'models') needsReload = true;
        showStatus(kind === 'models' ? '输入已修改，请再次获取模型。' : '输入已修改，请重新加载配置后继续。');
        return;
      }
      if (kind === 'models') {
        if (result.revision !== revision || configuration?.revision !== revision) {
          needsReload = true;
          clearModels();
          showStatus(FAILURE_MESSAGES[409], true);
          return;
        }
        if (!Array.isArray(result.models) || result.models.length > 4096
          || result.models.some((id) => typeof id !== 'string' || !id || id.length > 256)) {
          throw new Error('invalid-response');
        }
        clearModels();
        for (const id of result.models) {
          const option = document.createElement('option');
          option.value = id;
          option.textContent = id;
          modelList.append(option);
        }
        if (result.models.length > 0) {
          if (modelCount) modelCount.textContent = `共 ${result.models.length} 个`;
          if (modelPicker) modelPicker.hidden = false;
          modelList.value = result.models.includes(model.value) ? model.value : '';
          showStatus(`已获取 ${result.models.length} 个模型。点选填入上方输入框，或继续手填后保存。`);
        } else {
          showStatus('连接没有返回可选模型，可直接在“当前模型 ID”手填后保存。');
        }
      } else {
        const saved = readConfiguration(result, kind);
        displayConfiguration(saved);
        if (saved.needsUrlRepair) {
          showStatus('已保存的 Base URL 无效，翻译已暂停。请修正地址并输入新 API Key 后保存。', true);
          return;
        }
        showStatus(kind === 'save' ? '配置已保存。当前模型与调用上限已生效。' : '已加载最新配置。');
      }
    } catch (error) {
      if (lifecycle.signal.aborted || pending !== operation) return;
      if (error.status === 409) needsReload = true;
      if (error.status === 401 || error.status === 403) {
        lastAuthStatus = error.status;
        clearDisplay(error.status);
      }
      if (kind === 'save' && !error.status) needsReload = true;
      const message = operation.timedOut ? '请求超时，请重新加载后重试。'
        : error.message === 'invalid-response' || error instanceof SyntaxError ? '服务返回格式异常，请重新加载后重试。'
        : FAILURE_MESSAGES[error.status] || '请求未完成，请检查网络和 GitHub 登录后重新加载。';
      showStatus(message, true, { showLogin: error.status === 401 });
    } finally {
      clearTimeout(operation.timeout);
      if (pending === operation) {
        pending = undefined;
        apiKey.value = '';
        if (!lifecycle.signal.aborted) {
          if (needsReload) clearModels();
          updateControls();
        }
      }
    }
  }

  form.addEventListener('input', (event) => {
    if (event.target === modelList) return;
    editGeneration += 1;
    if (event.target === model) {
      const matched = [...modelList.options].some((option) => option.value === model.value);
      modelList.value = matched ? model.value : '';
    }
    updateControls();
  }, { signal: lifecycle.signal });

  modelList.addEventListener('change', () => {
    if (!modelList.value) return;
    model.value = modelList.value;
    editGeneration += 1;
    showStatus('已填入模型 ID，请点击“保存配置”使其生效。');
  }, { signal: lifecycle.signal });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (pending || !configuration || needsReload || !form.reportValidity()) return;
    const address = parseTranslationBaseUrl(baseUrl.value);
    if (!address) {
      baseUrl.focus();
      showStatus('请填写有效的公共 HTTPS 地址。输入和补齐 /v1、编码后的 Base URL 均不能超过 2048 个字符。', true);
      return;
    }
    const key = apiKey.value.trim();
    if (!key && (!configuration.hasApiKey || hasConnectionChanges(address))) {
      apiKey.focus();
      showStatus('请为当前 Base URL 输入 API Key 后保存。', true);
      return;
    }
    const body = {
      revision: configuration.revision,
      baseUrl: baseUrl.value,
      model: model.value.trim(),
      dailyLimit: Number(dailyLimit.value),
      minuteLimit: Number(minuteLimit.value),
    };
    if (key) body.apiKey = key;
    void request('save', 'PUT', CONFIGURATION_PATH, body);
  }, { signal: lifecycle.signal });

  reloadButton.addEventListener('click', () => {
    void request('load', 'GET', CONFIGURATION_PATH);
  }, { signal: lifecycle.signal });

  modelsButton.addEventListener('click', () => {
    if (!configuration || needsReload || hasConnectionChanges()) return;
    void request('models', 'POST', `${CONFIGURATION_PATH}/models`, { revision: configuration.revision });
  }, { signal: lifecycle.signal });

  window.addEventListener('storage', (event) => {
    if (event.key !== 'sveltia-cms.user' && event.key !== null) return;
    const nextIdentity = readAuthIdentity();
    const identityChanged = !sameAuthIdentity(authIdentity, nextIdentity);
    const recoveringFromAuthError = (lastAuthStatus === 401 || lastAuthStatus === 403) && Boolean(nextIdentity.token);
    if (!identityChanged && !recoveringFromAuthError) return;
    authIdentity = nextIdentity;
    if (pending) {
      clearTimeout(pending.timeout);
      pending.controller.abort();
      pending = undefined;
    }
    clearDisplay(nextIdentity.token ? null : 401);
    void request('load', 'GET', CONFIGURATION_PATH);
  }, { signal: lifecycle.signal });

  window.addEventListener('pagehide', () => {
    lifecycle.abort();
    clearTimeout(pending?.timeout);
    pending?.controller.abort();
    apiKey.value = '';
  }, { once: true, signal: lifecycle.signal });

  void request('load', 'GET', CONFIGURATION_PATH);
}

mountTranslationSettings();
window.addEventListener('pageshow', (event) => {
  if (event.persisted) mountTranslationSettings();
});
