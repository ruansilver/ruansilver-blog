import type { BackgroundManifest, BackgroundManifestEntry } from '../immersive-backgrounds/manifest.ts';
import {
  clearBackgroundPreference,
  CLOCK_BACKGROUND_KEY,
  FOCUS_BACKGROUND_KEY,
  readBackgroundPreference,
  saveBackgroundPreference,
  type PreferenceStorage,
} from './immersive-preferences.ts';
import {
  closeImmersiveDialog,
  handleImmersiveDialogKeydown,
  openImmersiveDialog,
} from './immersive-dialog.ts';

export const BACKGROUND_GALLERY_PAGE_SIZE = 16;

export type BackgroundAction = 'select' | 'default' | 'saved';

export interface ApplyBackgroundOptions {
  immediate: boolean;
  action: BackgroundAction;
}

export interface BackgroundGalleryOptions {
  mode: 'clock' | 'focus';
  defaultId?: string;
  defaultSrc?: string;
  defaultSolid?: boolean;
  isSolidMode: () => boolean;
  isSolidSurface: () => boolean;
  currentTheme: () => 'dark' | 'light';
  selectSolid: (theme: 'dark' | 'light') => void;
  restoreDefaultSolid: () => void;
  applyBackground: (entry: BackgroundManifestEntry | null, options: ApplyBackgroundOptions) => Promise<boolean>;
  cancelBackground: () => void;
  storage?: PreferenceStorage | null;
  fetchImpl?: typeof fetch;
  intersectionObserver?: typeof IntersectionObserver;
}

let manifestPromise: Promise<BackgroundManifest> | null = null;

function isManifest(value: unknown): value is BackgroundManifest {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<BackgroundManifest>;
  return candidate.version === 1 && Array.isArray(candidate.backgrounds);
}

export function resetBackgroundManifestMemo(): void {
  manifestPromise = null;
}

export async function fetchBackgroundManifest(fetchImpl: typeof fetch = fetch): Promise<BackgroundManifest> {
  if (!manifestPromise) {
    manifestPromise = fetchImpl('/bg-manifest.json', { credentials: 'same-origin' })
      .then((response) => {
        if (!response.ok) throw new Error(`manifest HTTP ${response.status}`);
        return response.json();
      })
      .then((value) => {
        if (!isManifest(value)) throw new Error('背景清单格式无效');
        return value;
      })
      .catch((error) => {
        manifestPromise = null;
        throw error;
      });
  }
  return manifestPromise;
}

function filenameFromId(id: string): string {
  return decodeURIComponent(id.split('/').pop() ?? id).replace(/\.webp$/i, '');
}

export function backgroundDisplaySource(
  entry: BackgroundManifestEntry,
  devicePixelRatio = typeof window === 'undefined' ? 1 : window.devicePixelRatio,
): string {
  return devicePixelRatio > 1.5
    ? (entry.variants.highDensity.src || entry.variants.display.src)
    : (entry.variants.display.src || entry.variants.highDensity.src);
}

export class BackgroundGalleryController {
  private readonly options: BackgroundGalleryOptions;
  private readonly dialog: HTMLElement | null;
  private readonly grid: HTMLElement | null;
  private readonly status: HTMLElement | null;
  private readonly count: HTMLElement | null;
  private readonly sentinel: HTMLElement | null;
  private readonly defaultButton: HTMLButtonElement | null;
  private readonly abortController = new AbortController();
  private readonly entries = new Map<string, BackgroundManifestEntry>();
  private orderedEntries: BackgroundManifestEntry[] = [];
  private rendered = 0;
  private readonly key: typeof CLOCK_BACKGROUND_KEY | typeof FOCUS_BACKGROUND_KEY;
  private currentId = '';
  private manifestLoad?: Promise<boolean>;
  private defaultEntry: BackgroundManifestEntry | null = null;
  private observer: IntersectionObserver | null = null;
  private loading = false;
  private destroyed = false;
  private selection = 0;

  constructor(options: BackgroundGalleryOptions) {
    this.options = { ...options };
    this.dialog = document.getElementById('immersive-background-gallery');
    this.grid = this.dialog?.querySelector<HTMLElement>('[data-gallery-grid]') ?? null;
    this.status = this.dialog?.querySelector<HTMLElement>('[data-gallery-status]') ?? null;
    this.count = this.dialog?.querySelector<HTMLElement>('[data-gallery-count]') ?? null;
    this.sentinel = this.dialog?.querySelector<HTMLElement>('[data-gallery-sentinel]') ?? null;
    this.defaultButton = this.dialog?.querySelector<HTMLButtonElement>('[data-gallery-default]') ?? null;
    this.key = options.mode === 'clock' ? CLOCK_BACKGROUND_KEY : FOCUS_BACKGROUND_KEY;
  }

  mount(): () => void {
    if (!this.dialog || !this.grid) return () => {};
    const signal = this.abortController.signal;
    document.addEventListener('click', this.onDocumentClick, { signal });
    document.addEventListener('keydown', this.onDocumentKeydown, { signal });
    this.defaultButton?.addEventListener('click', this.restoreDefault, { signal });
    const Observer = this.options.intersectionObserver ?? window.IntersectionObserver;
    if (Observer && this.sentinel) {
      this.observer = new Observer((records) => {
        if (records.some((record) => record.isIntersecting)) this.appendNextPage();
      }, { root: this.dialog.querySelector<HTMLElement>('.immersive-gallery__panel'), rootMargin: '240px' });
      this.observer.observe(this.sentinel);
    }
    void this.ensureManifest();
    return () => this.destroy();
  }

  private readonly onDocumentClick = (event: Event): void => {
    const target = event.target as Element | null;
    const opener = target?.closest<HTMLElement>('[data-open-immersive-gallery]');
    if (opener && this.dialog?.dataset.mode === this.options.mode) {
      event.preventDefault();
      if (this.dialog) {
        this.markSelected();
        openImmersiveDialog(this.dialog, opener, {
          openEvent: 'immersive-gallery:open',
          closeEvent: 'immersive-gallery:close',
        });
      }
      return;
    }
    if (target?.closest('[data-close-immersive-gallery]') && this.dialog) {
      event.preventDefault();
      closeImmersiveDialog(this.dialog, {
        openEvent: 'immersive-gallery:open',
        closeEvent: 'immersive-gallery:close',
      });
      return;
    }
    const solidCard = target?.closest<HTMLButtonElement>('[data-gallery-solid]');
    if (solidCard && this.dialog?.contains(solidCard)) {
      event.preventDefault();
      this.selectSolid(solidCard.dataset.gallerySolid === 'light' ? 'light' : 'dark');
      return;
    }
    const card = target?.closest<HTMLButtonElement>('[data-gallery-id]');
    if (card && this.grid?.contains(card)) {
      event.preventDefault();
      void this.select(card.dataset.galleryId ?? '');
    }
  };

  private readonly onDocumentKeydown = (event: KeyboardEvent): void => {
    if (!this.dialog || this.dialog.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeImmersiveDialog(this.dialog, { openEvent: 'immersive-gallery:open', closeEvent: 'immersive-gallery:close' });
      return;
    }
    handleImmersiveDialogKeydown(event);
  };

  private beginSelection(): number {
    this.options.cancelBackground();
    return ++this.selection;
  }

  private selectSolid(theme: 'dark' | 'light'): void {
    this.beginSelection();
    this.options.selectSolid(theme);
    this.markSelected();
    this.setStatus(theme === 'light' ? '已切换至纯色 · 浅色' : '已切换至纯色 · 深色');
  }

  private readonly restoreDefault = async (): Promise<void> => {
    const selection = this.beginSelection();
    if (this.options.defaultSolid) {
      this.options.restoreDefaultSolid();
      clearBackgroundPreference(this.key, this.options.storage);
      this.markSelected();
      this.setStatus('已恢复默认纯色背景');
      return;
    }
    const loaded = await this.ensureManifest();
    if (this.destroyed || selection !== this.selection) return;
    if (!this.defaultEntry && (this.options.defaultId || this.options.defaultSrc)) {
      if (loaded) this.setStatus('管理员默认背景暂不可用，请稍后重试。');
      return;
    }
    await this.apply(this.defaultEntry, 'default', selection);
  };

  private ensureManifest(): Promise<boolean> {
    return this.manifestLoad ??= this.loadManifest();
  }

  private async loadManifest(): Promise<boolean> {
    const saved = readBackgroundPreference(this.key, Date.now(), this.options.storage);
    this.setStatus('正在加载背景…');
    try {
      const manifest = await fetchBackgroundManifest(this.options.fetchImpl ?? fetch);
      if (this.destroyed) return false;
      const sortedEntries = manifest.backgrounds
        .filter((entry) => entry?.id && entry.variants?.thumbnail?.src?.startsWith('/_astro/'))
        .sort((a, b) => a.id.localeCompare(b.id));
      sortedEntries.forEach((entry) => this.entries.set(entry.id, entry));
      this.defaultEntry = this.options.defaultId
        ? this.entries.get(this.options.defaultId) ?? null
        : sortedEntries.find((entry) => entry.variants.display.src === this.options.defaultSrc) ?? null;
      // 首屏是构建时的默认图。访客旧图可以置顶，但须等应用完成后才选中。
      this.currentId = this.defaultEntry?.id ?? '';
      const current = this.selection === 0 && saved
        ? readBackgroundPreference(this.key, Date.now(), this.options.storage) : null;
      const restoreSaved = saved && current?.id === saved.id && current.savedAt === saved.savedAt;
      const savedEntry = restoreSaved ? this.entries.get(saved.id) : undefined;
      if (restoreSaved && !savedEntry) clearBackgroundPreference(this.key, this.options.storage);
      const pinnedEntries = [savedEntry, this.defaultEntry]
        .filter((entry): entry is BackgroundManifestEntry => Boolean(entry));
      const pinnedIds = new Set(pinnedEntries.map(({ id }) => id));
      this.orderedEntries = [
        ...pinnedEntries.filter((entry, index, entries) => entries.findIndex(({ id }) => id === entry.id) === index),
        ...sortedEntries.filter(({ id }) => !pinnedIds.has(id)),
      ];
      this.count && (this.count.textContent = `${this.orderedEntries.length} 张背景`);
      this.setStatus(this.orderedEntries.length ? '' : '当前图库为空，请稍后再试。');
      this.appendNextPage();
      if (savedEntry && savedEntry.id !== this.currentId && !this.options.isSolidMode()) {
        void this.apply(savedEntry, 'saved', this.selection);
      }
      return true;
    } catch {
      this.manifestLoad = undefined;
      this.setStatus('暂时无法加载背景，请稍后重试。');
      return false;
    }
  }

  private appendNextPage(): void {
    if (this.loading || this.destroyed || !this.grid || this.rendered >= this.orderedEntries.length) return;
    this.loading = true;
    const entries = this.orderedEntries.slice(this.rendered, this.rendered + BACKGROUND_GALLERY_PAGE_SIZE);
    this.rendered += entries.length;
    this.grid.append(...entries.map((entry) => this.createCard(entry)));
    this.markSelected();
    this.loading = false;
  }

  private createCard(entry: BackgroundManifestEntry): HTMLButtonElement {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'immersive-gallery__card';
    card.dataset.galleryId = entry.id;
    card.setAttribute('aria-pressed', String(entry.id === this.currentId));
    const image = document.createElement('img');
    image.src = entry.variants.thumbnail.src;
    image.width = entry.variants.thumbnail.width;
    image.height = entry.variants.thumbnail.height;
    image.alt = `${filenameFromId(entry.id)} 背景预览`;
    image.loading = 'lazy';
    image.decoding = 'async';
    const label = document.createElement('span');
    label.className = 'immersive-gallery__label';
    label.textContent = filenameFromId(entry.id);
    card.append(image, label);
    return card;
  }

  private async select(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    const selection = this.beginSelection();
    if (!this.options.isSolidSurface() && id === this.currentId) {
      this.setStatus('');
      return;
    }
    await this.apply(entry, 'select', selection);
  }

  private async apply(
    entry: BackgroundManifestEntry | null,
    action: BackgroundAction,
    selection: number,
  ): Promise<void> {
    this.setStatus('正在预加载背景…');
    let applied: boolean;
    try {
      applied = await this.options.applyBackground(entry, { immediate: action !== 'select', action });
    } catch {
      if (selection === this.selection) this.setStatus('背景预加载失败，当前背景未改变，可重试。');
      return;
    }
    if (this.destroyed || selection !== this.selection) return;
    if (!applied) {
      this.setStatus('背景切换失败，当前背景未改变，可重试。');
      return;
    }
    this.currentId = entry?.id ?? '';
    this.markSelected();
    if (action === 'default') {
      clearBackgroundPreference(this.key, this.options.storage);
      this.setStatus(entry ? '已恢复管理员默认背景' : '已恢复默认纯色背景');
    } else if (action === 'select') {
      saveBackgroundPreference(this.key, this.currentId, Date.now(), this.options.storage);
      this.setStatus(`已切换至 ${filenameFromId(this.currentId)}`);
    } else {
      this.setStatus('');
    }
  }

  private markSelected(): void {
    const solidSurface = this.options.isSolidSurface();
    const activeTheme = this.options.currentTheme();
    this.dialog?.querySelectorAll<HTMLButtonElement>('[data-gallery-solid]').forEach((card) => {
      const selected = solidSurface && card.dataset.gallerySolid === activeTheme;
      card.setAttribute('aria-pressed', String(selected));
      card.classList.toggle('is-selected', selected);
    });
    this.grid?.querySelectorAll<HTMLButtonElement>('[data-gallery-id]').forEach((card) => {
      const selected = !solidSurface && card.dataset.galleryId === this.currentId;
      card.setAttribute('aria-pressed', String(selected));
      card.classList.toggle('is-selected', selected);
    });
  }

  private setStatus(message: string): void {
    if (!this.destroyed && this.status) this.status.textContent = message;
  }

  private destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.abortController.abort();
    this.observer?.disconnect();
    this.observer = null;
  }
}

export function mountBackgroundGallery(options: BackgroundGalleryOptions): () => void {
  return new BackgroundGalleryController(options).mount();
}
