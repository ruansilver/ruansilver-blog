export type FileSource = { sourceId: string; file: File };

// Holds only user-selected File references. Reading and dispatch belong to the
// transfer session; clearing a draft releases this owner's references only.
export function createFileDraft() {
  const sources = new Map<string, File>();
  return {
    get size(): number { return sources.size; },
    add(files: Iterable<File>): void {
      for (const file of files) sources.set(crypto.randomUUID(), file);
    },
    entries(): FileSource[] {
      return Array.from(sources, ([sourceId, file]) => ({ sourceId, file }));
    },
    remove(sourceId: string): void { sources.delete(sourceId); },
    clear(): void { sources.clear(); },
  };
}
