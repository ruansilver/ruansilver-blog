// Apply once to the pinned, self-hosted distribution. No browser-side source rewriting.
// Keep the upstream MIT notice and all other bytes intact. Never patch an unknown release.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const CMS = new URL('../public/admin/sveltia-cms.js', import.meta.url);
const UPSTREAM = '2044b072c10d68a8e5459f44cc954b08a9309ace04c314d9028fc32a63db4d35';

// This code runs inside the CMS closure. Keep the original local {{now}} / Today
// computation and native picker, including min/max, focus, clear and required checks.
function rsCalendarField(field) {
  return field.type === 'date' && field.format === 'YYYY-MM-DD'
    && !field.input_timezone && !field.output_utc && !field.picker_utc;
}

function rsValidDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const day = new Date(value + 'T00:00:00Z');
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

function rsCanCreate(collectionName, currentPath) {
  if (currentPath === '/collections/' + collectionName) return true;
  window.dispatchEvent(new Event('rs-collection-changing'));
  return false;
}

function rsDraftValues(draft) {
  // Compare only. Never normalize the actual content or backup. Sveltia
  // initializes empty locale slugs and absent optional text/number fields
  // on mount, even if the author only focuses a control.
  const populated = values => Object.fromEntries(Object.entries(values)
    .filter(([, value]) => value != null && value !== ''));
  const locales = map => Object.fromEntries(Object.entries(map)
    .map(([locale, values]) => [locale, populated(values)]));
  return {
    originalSlugs: populated(draft.originalSlugs),
    currentSlugs: populated(draft.currentSlugs),
    originalValues: locales(draft.originalValues),
    currentValues: locales(draft.currentValues),
  };
}

function rsProtectDraft(isModified) {
  const events = new AbortController();
  const options = { signal: events.signal };
  const canLeave = () => !isModified() || window.confirm('当前内容还没有保存。确定离开编辑页吗？');
  if (window.navigation) {
    window.navigation.addEventListener('navigate', event => {
      if (event.cancelable && event.destination.sameDocument &&
          new URL(event.destination.url).hash !== location.hash && !canLeave()) {
        event.preventDefault();
      }
    }, options);
  } else {
    // Older browsers cannot cancel hash navigation before the URL changes.
    window.addEventListener('hashchange', event => {
      if (!canLeave()) {
        event.stopImmediatePropagation();
        history.replaceState(history.state, '', event.oldURL);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }
    }, { ...options, capture: true });
  }
  window.addEventListener('beforeunload', event => {
    if (isModified()) {
      event.preventDefault();
      event.returnValue = true;
    }
  }, options);
  return () => events.abort();
}

const inserts = [
  ['var XL,ZL,QL,$L,eR,tR,nR,rR,iR,aR,oR,sR,cR,lR,uR,dR;', [
    rsCalendarField, rsValidDay, rsCanCreate, rsDraftValues, rsProtectDraft,
  ].join('\n')],
  // Do not parse calendar fields through local midnight in either direction.
  ['lR=({inputValue:e,currentValue:t,fieldConfig:n,timeZone:r,outputUTC:i})=>{',
    'if (rsCalendarField(n)) return e === "" && t == null ? undefined : e;'],
  ['uR=({currentValue:e,fieldConfig:t,timeZone:n})=>{',
    'if (rsCalendarField(t)) return e ?? "";'],
  ['dR=({locale:e,fieldConfig:t,currentValue:n})=>{',
    'if (rsCalendarField(t)) return !n || rsValidDay(n) ? n || "" : "日期无效";'],
  // The original equality check compares parsed instants, even for an invalid old day.
  ['sR=(e,t)=>{let{format:n,timeOnly:r,utc:i,outputUTC:a}=dI(t),o=i||a;',
    'if (rsCalendarField(t)) return e && rsValidDay(e) ? new Date(e + "T00:00:00Z") : undefined;'],
  ['$Ee=({fieldConfig:e,value:t})=>{',
    'if (rsCalendarField(e) && t && !rsValidDay(t)) return { validity: { customError: true, customErrorMessage: "请输入有效日期（YYYY-MM-DD）" } };'],
  // Sveltia handles trusted hashchange in a view transition. Check the actual
  // collection at invocation, including the empty-state button and shortcut.
  ['d=M(()=>z(l)?Lf:Rd),f=(e=!1)=>{',
    'if (!rsCanCreate(t.collectionName, FQ().path)) return;'],
  // With no index file, the plain button must not open an empty modal when
  // the action above is rejected. Keep the split button's real menu.
  ['get keyShortcuts(){return c()},onclick:()=>f(),startIcon:e,popup:',
    '!z(l) ? undefined :'],
  // Editor lifecycle, draft store and successful save. Never prompt on a completed save.
  // Backups also need to see trusted input without a preceding key or pointer
  // (IME, autofill, mobile paste). Use the editor's existing interaction handler.
  ['_a(`pointerdown`,t,Ee),_a(`keydown`,t,Ee),', '_a("input", t, Ee),'],
  ['let{originalLocales:t,currentLocales:n,originalSlugs:r,currentSlugs:i,originalValues:a,currentValues:o}=e;',
    'if (["posts", "notes"].includes(e.collectionName)) ({originalSlugs:r,currentSlugs:i,originalValues:a,currentValues:o} = rsDraftValues(e));'],
  ['function zAe(e,t){O(t,!0),G(e,qAe);',
    'let rsSaved = false; tc(() => rsProtectDraft(() => !rsSaved && A(SQ) && A(u3) && ["posts", "notes"].includes(A(s3)?.collectionName)));'],
  ['let t=await LAe({skipCI:e});', 'rsSaved = true;'],
  ['n?window.history.replaceState(...d):window.history.pushState(...d),',
    'window.location.href === new URL(u).href &&'],
  ['window.navigation.back()',
    '.committed.catch(error => { if (error.name !== "AbortError") throw error; })'],
  // Concurrent first opens can both ask for version n+1. Only one of them
  // receives upgradeneeded. Re-open the missing store on the resulting version.
  ['async#s(', 'rsRetry = true'],
  ['return e&&(t.close(),t=await this.#o(n+1)),',
    'rsRetry && !t.objectStoreNames.contains(i) ? (t.close(), this.#s(false)) : ('],
  ['t.onversionchange=()=>{t.close(),this.#e=void 0},t', ')'],
];

function adapt(source, reverse = false) {
  for (const [anchor, code] of inserts) {
    const adapted = anchor + '\n/* ruansilver writing */\n' + code + '\n';
    const parts = source.split(reverse ? adapted : anchor);
    assert.equal(parts.length, 2, 'Unexpected Sveltia integration point: ' + anchor);
    source = parts.join(reverse ? anchor : adapted);
  }
  return source;
}

const source = readFileSync(CMS, 'utf8');
const action = process.argv[2] ?? '--check';
assert.ok(['--check', '--apply', '--restore'].includes(action));
const clean = action === '--apply' ? source : adapt(source, true);
assert.equal(createHash('sha256').update(clean).digest('hex'), UPSTREAM, 'Expected unmodified Sveltia CMS 0.182.0');
const patched = adapt(clean);
assert.equal(adapt(patched, true), clean);
const output = action === '--restore' ? clean : patched;
if (action === '--check') assert.ok(output === source, 'The checked-in CMS does not match the writing adapter');
else writeFileSync(CMS, output);
console.log('Sveltia CMS 0.182.0', action, createHash('sha256').update(output).digest('hex'));
