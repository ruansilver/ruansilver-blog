import { readGitHubToken } from './github-auth.js';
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
  const modelList = document.querySelector('#translation-model-list');
  const dailyLimit = document.querySelector('#translation-daily-limit');
  const minuteLimit = document.querySelector('#translation-minute-limit');
  const saveButton = document.querySelector('#translation-save');
  const reloadButton = document.querySelector('#translation-reload');
  const modelsButton = document.querySelector('#translation-load-models');
  const status = document.querySelector('#translation-status');
  const lifecycle = new AbortController();
  let configuration;
  let pending;
  let editGeneration = 0;
  let needsReload = false;

  function showStatus(message, error = false) {
    status.textContent = message;
    status.dataset.error = String(error);
  }

  function hasConnectionChanges(address = parseTranslationBaseUrl(baseUrl.value)) {
    return !configuration || address !== configuration.baseUrl || apiKey.value.length > 0;
  }

  function updateControls() {
    const busy = Boolean(pending);
    fields.disabled = busy || !configuration || needsReload;
    saveButton.disabled = busy || !configuration || needsReload;
    reloadButton.disabled = busy;
    modelsButton.disabled = busy || !configuration?.hasApiKey || needsReload || hasConnectionChanges();
    modelList.disabled = modelsButton.disabled || modelList.options.length < 2;
    form.setAttribute('aria-busy', String(busy));
  }

  function clearModels() {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = '获取模型后选择，或在下方手填';
    modelList.replaceChildren(option);
  }

  function displayConfiguration(value) {
    configuration = value;
    needsReload = false;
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
    const operation = { controller: new AbortController(), timedOut: false };
    const generation = editGeneration;
    const revision = configuration?.revision;
    pending = operation;
    updateControls();
    showStatus(kind === 'models' ? '正在获取已保存连接的模型…' : kind === 'save' ? '正在保存配置…' : '正在加载配置…');
    operation.timeout = setTimeout(() => {
      operation.timedOut = true;
      operation.controller.abort();
    }, REQUEST_TIMEOUT_MS);
    try {
      const token = readGitHubToken();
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
      if (readGitHubToken() !== token) throw Object.assign(new Error('github-login-changed'), { status: 401 });
      if (generation !== editGeneration) {
        if (kind !== 'models') needsReload = true;
        showStatus(kind === 'models' ? '输入已修改，请再次获取模型。' : '输入已修改，请重新加载配置后继续。');
        return;
      }
      if (kind === 'models') {
        if (result.revision !== revision || configuration?.revision !== revision) {
          needsReload = true;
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
        modelList.value = result.models.includes(model.value) ? model.value : '';
        showStatus(result.models.length ? `已获取 ${result.models.length} 个模型。选择或手填模型 ID 后请保存。` : '连接没有返回可选模型，可手填服务商提供的模型 ID 后保存。');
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
      if (error.status === 401 || error.status === 403) configuration = undefined;
      if (kind === 'save' && !error.status) needsReload = true;
      const message = operation.timedOut ? '请求超时，请重新加载后重试。'
        : error.message === 'invalid-response' || error instanceof SyntaxError ? '服务返回格式异常，请重新加载后重试。'
        : FAILURE_MESSAGES[error.status] || '请求未完成，请检查网络和 GitHub 登录后重新加载。';
      showStatus(message, true);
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
    if (event.target === model) modelList.value = model.value;
    updateControls();
  }, { signal: lifecycle.signal });

  modelList.addEventListener('change', () => {
    if (!modelList.value) return;
    model.value = modelList.value;
    editGeneration += 1;
    showStatus('已选择模型，请保存配置。');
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
