import { readCmsUser, readGitHubToken } from './github-auth.js';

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

const STATUS_PATH = '/api/transfer/admin/turn';
const REQUEST_TIMEOUT_MS = 30000;
const POLL_INTERVAL_MS = 60000;
const STATES = { active: '正常签发', warning: '接近保护阈值', stopped: '已停止签发', disabled: '已关闭签发', unavailable: '暂停签发' };
const REASONS = {
  ready: '当前用量在保护范围内，服务端按预算签发和续签。',
  'turn-not-configured': 'TURN 服务端连接待配置，当前暂停签发。',
  'turn-analytics-unavailable': '官方用量暂不可用，当前暂停签发和续签。',
  'turn-billing-unavailable': '共享用量对账暂不可用，当前暂停签发和续签。',
  'turn-history-unavailable': '当前周期的历史用量覆盖不完整，服务端已暂停签发和续签。',
  'turn-upstream-unavailable': 'TURN 凭据服务暂不可用，请稍后重试。',
  'turn-usage-stale': '用量快照已过期，当前暂停签发和续签。请同步官方用量。',
  'turn-budget-exhausted': '已达到停止阈值，服务端已停止签发和续签。',
  'turn-safety-reserve': '剩余额度已进入安全预留范围，服务端已停止签发和续签。',
  'turn-disabled': '管理员已关闭 TURN 凭据签发和续签。',
  'turn-credentials-limit': '有效凭据数量已达到保护上限，等待已有凭据释放。',
  'turn-rate-limited': '凭据请求达到频率上限，请稍后重试。',
};
const FAILURE_MESSAGES = {
  400: '设置输入有误。请检查预警阈值、停止阈值和凭据有效期。',
  401: '请先在内容工作台通过 GitHub 登录，再重新加载 TURN 流量。',
  403: '当前 GitHub 账号没有本站内容仓库的写权限。',
  409: '保护设置已被更新。请重新加载最新设置后再保存。',
  429: '请求过于频繁，请稍后重试。',
  502: 'Cloudflare 返回异常。请稍后同步官方用量。',
  503: 'TURN 监控暂不可用。请检查服务端配置后重新加载。',
  504: 'Cloudflare 响应超时，请稍后重试。',
};
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const cycleFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' });
const nonnegative = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
function formatBytes(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (value > 0 && value < 1e7) return '<0.01 GB';
  return `${numberFormat.format(value / 1e9)} GB`;
}
function formatDate(value) {
  if (!nonnegative(value) || value <= 0) return '—';
  const utc8 = new Date(value + 8 * 60 * 60 * 1000).toISOString();
  return utc8.slice(5, 19).replace('-', '/').replace('T', ' ');
}

function readStatus(value) {
  const settings = value?.settings;
  const protection = value?.protection;
  const configured = value?.configured;
  if (!settings || !Number.isSafeInteger(settings.revision) || settings.revision < 0 || typeof settings.enabled !== 'boolean'
    || !Number.isInteger(settings.warningPercent) || settings.warningPercent < 50 || settings.warningPercent > 90
    || !Number.isInteger(settings.stopPercent) || settings.stopPercent <= settings.warningPercent || settings.stopPercent > 95
    || !Number.isInteger(settings.credentialTtlSeconds) || settings.credentialTtlSeconds < 60 || settings.credentialTtlSeconds > 600
    || !configured || ['turn', 'analytics', 'billing'].some((key) => typeof configured[key] !== 'boolean')
    || !protection || !Object.hasOwn(STATES, protection.state) || typeof protection.reason !== 'string'
    || !Number.isSafeInteger(protection.activeCredentials) || protection.activeCredentials < 0
    || !nonnegative(protection.reservedBytes) || !nonnegative(protection.updatedAtMs)) throw new Error('invalid-response');
  if (protection.revocationAccepted !== undefined && (!Number.isSafeInteger(protection.revocationAccepted)
    || protection.revocationAccepted < 0 || protection.revocationAccepted > protection.activeCredentials)) throw new Error('invalid-response');
  const usage = value.usage;
  if (usage !== null && (!usage || !['cycleStartAtMs', 'cycleEndAtMs', 'updatedAtMs', 'accountEgressBytes', 'siteEgressBytes', 'sharedEgressBytes', 'quotaBytes', 'percent'].every((key) => nonnegative(usage[key]))
    || usage.quotaBytes <= 0 || typeof usage.remainingBytes !== 'number' || !Number.isFinite(usage.remainingBytes)
    || usage.cycleEndAtMs <= usage.cycleStartAtMs || !Array.isArray(usage.history) || usage.history.length > 400
    || usage.history.some((day) => !day || !/^\d{4}-\d{2}-\d{2}$/.test(day.date) || !nonnegative(day.egressBytes)))) throw new Error('invalid-response');
  if (usage && ['sfuEgressBytes', 'sfuIngressBytes'].some((key) => usage[key] !== undefined && !nonnegative(usage[key]))) throw new Error('invalid-response');
  if (value.billing !== null && (!value.billing || !nonnegative(value.billing.updatedAtMs)
    || typeof value.billing.sharedUsageKnown !== 'boolean' || typeof value.billing.status !== 'string')) throw new Error('invalid-response');
  return value;
}

function mountTurnSettings() {
  const form = document.querySelector('#turn-form');
  const fields = document.querySelector('#turn-fields');
  const enabled = document.querySelector('#turn-enabled');
  const warning = document.querySelector('#turn-warning');
  const stop = document.querySelector('#turn-stop');
  const ttl = document.querySelector('#turn-ttl');
  const status = document.querySelector('#turn-status');
  const loginLink = document.querySelector('#turn-login-link');
  const dirtyHint = document.querySelector('#turn-dirty-hint');
  const reloadConfirm = document.querySelector('#turn-reload-confirm');
  const reloadButton = document.querySelector('#turn-reload');
  const refreshButton = document.querySelector('#turn-refresh');
  const saveButton = document.querySelector('#turn-save');
  const lifecycle = new AbortController();
  let data;
  let pending;
  let reloadMessage = '';
  let actionError = '';
  let readFailed = false;
  let dirty = false;
  let authIdentity = readAuthIdentity();
  let lastAuthStatus = null;
  let pollTimer;

  if (loginLink) loginLink.href = workbenchLoginHref();

  const setText = (id, value) => { document.querySelector(`#turn-${id}`).textContent = value; };
  function syncDirtyHint() {
    if (dirtyHint) dirtyHint.hidden = !(dirty && !reloadMessage);
  }
  function closeReloadConfirm() {
    if (reloadConfirm?.open) reloadConfirm.close('programmatic');
  }
  function hasSettingsChanges() {
    if (!data?.settings) return false;
    return enabled.checked !== data.settings.enabled
      || warning.value !== String(data.settings.warningPercent)
      || stop.value !== String(data.settings.stopPercent)
      || ttl.value !== String(data.settings.credentialTtlSeconds);
  }
  function showStatus(message, error = false, { showLogin = false } = {}) {
    status.textContent = message;
    status.dataset.error = String(error);
    if (loginLink) loginLink.hidden = !showLogin;
  }
  function updateControls() {
    fields.disabled = Boolean(pending) || !data || Boolean(reloadMessage);
    saveButton.disabled = fields.disabled;
    reloadButton.disabled = Boolean(pending);
    refreshButton.disabled = Boolean(pending) || !data;
    syncDirtyHint();
    form.setAttribute('aria-busy', String(Boolean(pending)));
  }
  function displaySettings(settings) {
    enabled.checked = settings.enabled;
    warning.value = String(settings.warningPercent);
    stop.value = String(settings.stopPercent);
    ttl.value = String(settings.credentialTtlSeconds);
    stop.min = String(settings.warningPercent + 1);
    dirty = false;
    reloadMessage = '';
    syncDirtyHint();
  }
  function display(value, replaceSettings = false) {
    data = value;
    if (replaceSettings) displaySettings(value.settings);
    setText('revision', `版本 ${value.settings.revision}`);
    setText('thresholds', `${value.settings.warningPercent}% 预警 · ${value.settings.stopPercent}% 停止`);
    const state = document.querySelector('#turn-state');
    state.dataset.state = value.protection.state;
    state.textContent = STATES[value.protection.state];
    document.querySelector('.turn-ruler').dataset.state = value.protection.state;
    const reason = REASONS[value.protection.reason] || '请核对用量和服务端配置，当前状态以服务端保护结果为准。';
    const syncError = value.protection.lastError && value.protection.lastError !== value.protection.reason
      ? REASONS[value.protection.lastError] || '最近一次官方用量同步异常，请重新同步。' : '';
    setText('reason', `${reason}${syncError ? ` ${syncError}` : ''}`);
    setText('reserved', formatBytes(value.protection.reservedBytes));
    setText('active', `${numberFormat.format(value.protection.activeCredentials)} 个 · 撤销已受理 ${value.protection.revocationAccepted === undefined ? '—' : numberFormat.format(value.protection.revocationAccepted)} 个`);
    for (const name of ['turn', 'analytics', 'billing']) {
      const element = document.querySelector(`#turn-config-${name}`);
      element.textContent = value.configured[name] ? '已配置' : '待配置';
      element.dataset.configured = String(value.configured[name]);
    }
    const usage = value.usage;
    const progress = document.querySelector('#turn-progress');
    progress.hidden = !usage;
    document.querySelector('#turn-ruler-empty').hidden = Boolean(usage);
    setText('total', usage ? formatBytes(usage.sharedEgressBytes) : '—');
    setText('remaining', usage ? formatBytes(usage.remainingBytes) : '—');
    setText('quota', usage ? formatBytes(usage.quotaBytes) : '—');
    setText('percent', usage ? `${numberFormat.format(usage.percent)}% 已用` : '—');
    setText('cycle', usage ? `${cycleFormat.format(new Date(usage.cycleStartAtMs))} 至 ${cycleFormat.format(new Date(usage.cycleEndAtMs))} · 官方统计周期` : '等待获取统计周期');
    setText('updated', usage ? `${formatDate(usage.updatedAtMs)} UTC+8` : '—');
    setText('account-egress', formatBytes(usage?.accountEgressBytes));
    setText('site-egress', formatBytes(usage?.siteEgressBytes));
    setText('sfu-egress', formatBytes(usage?.sfuEgressBytes));
    setText('account-ingress', formatBytes(usage?.accountIngressBytes));
    setText('site-ingress', formatBytes(usage?.siteIngressBytes));
    if (usage) {
      progress.value = Math.min(100, usage.percent);
      progress.setAttribute('aria-valuetext', `已使用 ${numberFormat.format(usage.percent)}%，估算剩余 ${formatBytes(usage.remainingBytes)}`);
    }
    const billing = value.billing;
    setText('billing', billing ? `${formatDate(billing.updatedAtMs)} UTC+8${billing.sharedUsageKnown ? ' · 每日对账' : ' · 共享用量待核实'}` : '等待官方对账');
    const body = document.querySelector('#turn-history-body');
    body.replaceChildren();
    for (const day of usage?.history ?? []) {
      const row = document.createElement('tr');
      const date = document.createElement('th');
      date.scope = 'row';
      date.textContent = day.date;
      const bytes = document.createElement('td');
      bytes.textContent = formatBytes(day.egressBytes);
      row.append(date, bytes);
      body.append(row);
    }
    const hasHistory = Boolean(usage?.history.length);
    document.querySelector('#turn-history').hidden = !hasHistory;
    document.querySelector('#turn-history-empty').hidden = hasHistory;
    setText('history-empty', usage ? '当前周期暂无已记录的每日流量。' : '等待获取每日流量。');
  }
  function clearDisplay() {
    data = undefined;
    for (const id of ['total', 'remaining', 'quota', 'percent', 'updated', 'reserved', 'active', 'billing', 'account-egress', 'site-egress', 'sfu-egress', 'account-ingress', 'site-ingress', 'config-turn', 'config-analytics', 'config-billing']) setText(id, '—');
    const state = document.querySelector('#turn-state');
    state.textContent = '等待授权';
    state.dataset.state = 'unavailable';
    setText('reason', '请通过内容工作台的 GitHub 登录读取服务端保护状态。');
    document.querySelector('#turn-progress').hidden = true;
    document.querySelector('#turn-ruler-empty').hidden = false;
    document.querySelector('#turn-history').hidden = true;
    document.querySelector('#turn-history-body').replaceChildren();
    document.querySelector('#turn-history-empty').hidden = false;
    enabled.checked = false;
    warning.value = '';
    stop.value = '';
    ttl.value = '';
    setText('revision', '尚未加载');
    setText('cycle', '等待获取统计周期');
  }
  function schedulePoll() {
    clearTimeout(pollTimer);
    if (!lifecycle.signal.aborted && !document.hidden) pollTimer = setTimeout(() => { void request('poll'); }, POLL_INTERVAL_MS);
  }
  async function request(kind, settings) {
    if (pending || lifecycle.signal.aborted) return;
    const operation = { controller: new AbortController(), timedOut: false };
    const requestIdentity = readAuthIdentity();
    authIdentity = requestIdentity;
    const token = requestIdentity.token;
    pending = operation;
    updateControls();
    if (kind !== 'poll') showStatus(kind === 'save' ? '正在保存保护设置…' : kind === 'refresh' ? '正在同步 Cloudflare 官方用量…' : '正在加载用量…');
    const timer = setTimeout(() => { operation.timedOut = true; operation.controller.abort(); }, REQUEST_TIMEOUT_MS);
    try {
      if (!token) throw Object.assign(new Error('github-login-required'), { status: 401 });
      const response = await fetch(kind === 'refresh' ? `${STATUS_PATH}/refresh` : kind === 'save' ? `${STATUS_PATH}/settings` : STATUS_PATH, {
        method: kind === 'save' ? 'PUT' : kind === 'refresh' ? 'POST' : 'GET',
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: operation.controller.signal,
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, ...(settings ? { 'Content-Type': 'application/json' } : {}) },
        body: settings ? JSON.stringify(settings) : undefined,
      });
      if (!response.ok) {
        response.body?.cancel().catch(() => {});
        throw Object.assign(new Error('request-failed'), { status: response.status });
      }
      const result = readStatus(await response.json());
      if (lifecycle.signal.aborted || pending !== operation) return;
      if (!sameAuthIdentity(readAuthIdentity(), requestIdentity)) throw Object.assign(new Error('github-login-changed'), { status: 401 });
      lastAuthStatus = null;
      const changedWhileEditing = dirty && data && result.settings.revision !== data.settings.revision;
      if (changedWhileEditing) {
        reloadMessage ||= FAILURE_MESSAGES[409];
        closeReloadConfirm();
      }
      display(result, kind === 'save' || kind === 'load' || !data || (!dirty && !reloadMessage));
      // A successful GET resolves a read failure, not a failed action or an uncertain save.
      if (kind !== 'poll') {
        actionError = kind === 'refresh' && result.protection.lastError ? '官方用量同步异常，请查看服务端保护状态后重试。' : '';
      }
      if (reloadMessage || actionError) showStatus(reloadMessage || actionError, true);
      else if (kind !== 'poll' || readFailed) {
        showStatus(kind === 'save' ? '保护设置已保存。' : kind === 'refresh' ? '已完成官方用量同步。' : '已加载最新用量和保护设置。');
      }
      readFailed = false;
    } catch (error) {
      if (lifecycle.signal.aborted || pending !== operation) return;
      if (error.status === 401 || error.status === 403) {
        lastAuthStatus = error.status;
        closeReloadConfirm();
        clearDisplay();
        dirty = false;
        reloadMessage = '';
      } else if (!data) {
        setText('state', '状态未获取');
        setText('reason', '当前保护状态待核实，请检查监控连接后重新加载。');
      } else {
        setText('state', `上次状态 · ${STATES[data.protection.state]}`);
        setText('reason', '当前显示上次成功读取的用量与保护状态，请重新加载确认。');
      }
      if (error.status === 409) {
        reloadMessage ||= FAILURE_MESSAGES[409];
        closeReloadConfirm();
      }
      if (kind === 'save' && !error.status) {
        reloadMessage = '保存结果尚未确认。请重新加载最新设置后再保存。';
        closeReloadConfirm();
      }
      const message = operation.timedOut ? '请求超时，请重新加载后重试。'
        : error.message === 'invalid-response' || error instanceof SyntaxError ? '服务返回格式异常，请重新加载后重试。'
        : FAILURE_MESSAGES[error.status] || '请求未完成，请检查网络和 GitHub 登录后重新加载。';
      readFailed = kind === 'load' || kind === 'poll';
      if (!readFailed) actionError = message;
      showStatus(reloadMessage && !readFailed ? reloadMessage : message, true, { showLogin: error.status === 401 });
    } finally {
      clearTimeout(timer);
      if (pending === operation) {
        pending = undefined;
        if (!lifecycle.signal.aborted) { updateControls(); schedulePoll(); }
      }
    }
  }
  form.addEventListener('input', () => {
    dirty = hasSettingsChanges();
    stop.min = String(Number(warning.value) + 1);
    stop.setCustomValidity('');
    syncDirtyHint();
  }, { signal: lifecycle.signal });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (pending || !data || reloadMessage) return;
    stop.setCustomValidity(Number(stop.value) <= Number(warning.value) ? '停止阈值须高于预警阈值。' : '');
    if (!form.reportValidity()) return;
    void request('save', { revision: data.settings.revision, enabled: enabled.checked, warningPercent: Number(warning.value), stopPercent: Number(stop.value), credentialTtlSeconds: Number(ttl.value) });
  }, { signal: lifecycle.signal });
  reloadButton.addEventListener('click', () => {
    if (pending) return;
    if (dirty && !reloadMessage) {
      if (reloadConfirm?.showModal) {
        reloadConfirm.returnValue = 'cancel';
        reloadConfirm.showModal();
      } else if (window.confirm('下方额度保护表单有未保存的修改。确定重新加载并放弃这些修改吗？')) {
        void request('load');
      }
      return;
    }
    void request('load');
  }, { signal: lifecycle.signal });
  reloadConfirm?.addEventListener('close', () => {
    if (reloadConfirm.returnValue === 'confirm') void request('load');
    else if (reloadConfirm.returnValue !== 'programmatic') reloadButton.focus();
  }, { signal: lifecycle.signal });
  refreshButton.addEventListener('click', () => { void request('refresh'); }, { signal: lifecycle.signal });
  document.addEventListener('visibilitychange', () => {
    clearTimeout(pollTimer);
    if (!document.hidden && !pending) void request('poll');
  }, { signal: lifecycle.signal });
  window.addEventListener('storage', (event) => {
    if (event.key !== 'sveltia-cms.user' && event.key !== null) return;
    const nextIdentity = readAuthIdentity();
    const identityChanged = !sameAuthIdentity(authIdentity, nextIdentity);
    const recoveringFromAuthError = (lastAuthStatus === 401 || lastAuthStatus === 403) && Boolean(nextIdentity.token);
    if (!identityChanged && !recoveringFromAuthError) return;
    authIdentity = nextIdentity;
    closeReloadConfirm();
    pending?.controller.abort();
    pending = undefined;
    clearDisplay();
    dirty = false;
    reloadMessage = '';
    actionError = '';
    syncDirtyHint();
    void request('load');
  }, { signal: lifecycle.signal });
  window.addEventListener('pagehide', () => {
    closeReloadConfirm();
    lifecycle.abort();
    clearTimeout(pollTimer);
    pending?.controller.abort();
  }, { once: true, signal: lifecycle.signal });
  void request('load');
}

mountTurnSettings();
window.addEventListener('pageshow', (event) => { if (event.persisted) mountTurnSettings(); });
