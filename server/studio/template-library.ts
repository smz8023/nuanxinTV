import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isInteractiveWorkflowTemplate } from '../../shared/interactive-cms.ts';
import type { LibrarySummary } from '../../shared/template-library.ts';
import type { WorkflowTemplate } from '../../shared/types.ts';
import type { PrismTemplateCatalog, PrismTemplateCatalogStatus } from '../projects/prism-templates.ts';
import { readJsonFile, writeJsonAtomic } from '../projects/store.ts';
import { localizeWorkflowTemplate } from '../projects/templates-interactive.ts';
import { mirrorTemplates, readBundle, serveMedia, type MediaKind } from './template-files.ts';

export interface LibraryEntry {
  template: WorkflowTemplate;
  order: number;
  published: boolean;
  imported: boolean;
  overrides?: Partial<WorkflowTemplate>;
}

interface Snapshot extends Omit<LibrarySummary, 'items'> {
  entries: LibraryEntry[];
  removed: string[];
}

export class LibraryConflict extends Error {}

function effective(entry: LibraryEntry): WorkflowTemplate {
  const { template, overrides } = entry;
  const textChanged = overrides?.name !== undefined || overrides?.description !== undefined;
  return { ...template, ...overrides, builtin: true, source: 'library', i18n: textChanged ? undefined : template.i18n };
}

function view(snapshot: Snapshot, drafts: boolean) {
  return snapshot.entries.filter(e => drafts || e.published)
    .map(e => ({ ...e, template: effective(e) }))
    .sort((a,b) => Number(!!b.template.featured) - Number(!!a.template.featured) || a.order - b.order);
}

// Only the owner process writes. Each worker notices the atomic index replacement
// on its next read, without restarting or keeping independent upstream caches.
export class TemplateLibrary {
  readonly root: string;
  private readonly index: string;
  private cached?: { key: string; data: Snapshot };
  private writing = false;

  constructor(root: string) {
    this.root = root;
    this.index = join(root, 'index.json');
  }

  private async read(): Promise<Snapshot> {
    const info = await stat(this.index, { bigint: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!info) return { version: null, revision: '0', syncedAt: null, entries: [], removed: [] };
    const key = info.ino + ':' + info.mtimeNs;
    if (this.cached?.key === key) return this.cached.data;
    const data = await readJsonFile<Snapshot>(this.index);
    this.cached = { key, data };
    return data;
  }

  private async change(revision: string, mutate: (state: Snapshot) => Promise<void>) {
    if (this.writing) throw new LibraryConflict();
    this.writing = true;
    try {
      const state = structuredClone(await this.read());
      if (state.revision !== revision) throw new LibraryConflict();
      await mutate(state);
      state.revision = randomUUID();
      await writeJsonAtomic(this.index, state);
      return await this.summary();
    } finally {
      this.writing = false;
    }
  }

  async summary(): Promise<LibrarySummary> {
    const data = await this.read();
    const items = view(data, true).map(({ template, order, published, imported }) => {
      const { id, name, description, category, aspectRatio, coverImageUrl, previewVideoUrl, featured,
        workflowMode, creationPrompt, nodeCount } = template;
      return { id, name, description, category, aspectRatio, coverImageUrl, previewVideoUrl, featured,
        workflowMode, creationPrompt, nodeCount, order, published, imported };
    });
    return { items, revision: data.revision, version: data.version, syncedAt: data.syncedAt };
  }

  async status(): Promise<PrismTemplateCatalogStatus> {
    const data = await this.read();
    return { mode: 'off', resourceId: 'local', publicationId: data.revision, version: data.version,
      prismCount: data.entries.filter(e => e.published).length, repositoryCount: 0,
      lastSyncedAt: data.syncedAt, lastError: null, usingSnapshot: true };
  }

  async reserved(id: string) {
    const data = await this.read();
    return data.removed.includes(id) || data.entries.some(entry => entry.template.id === id);
  }

  async list(custom: WorkflowTemplate[], locale: string, category?: WorkflowTemplate['category']) {
    const data = await this.read();
    const reserved = new Set([...data.removed, ...data.entries.map(e => e.template.id)]);
    const visible = view(data, false).map(e => localizeWorkflowTemplate(e.template, locale));
    const all = [...custom.filter(t => !reserved.has(t.id) && !isInteractiveWorkflowTemplate(t)), ...visible];
    return category ? all.filter(t => t.category === category) : all;
  }

  async media(kind: MediaKind, hash: string, request: Request, owner: boolean) {
    return serveMedia(this.root, view(await this.read(), owner).map(e => e.template), kind, hash, request);
  }

  downloadVerifiedBundle(template: WorkflowTemplate, signal?: AbortSignal) {
    return readBundle(this.root, template, signal);
  }

  sync(revision: string, upstream: PrismTemplateCatalog, fetcher?: typeof fetch) {
    return this.change(revision, async state => {
      const { templates, syncError } = await upstream.listPrismTemplatesWithStatus('zh-CN', true);
      const incoming = templates.filter(t => !isInteractiveWorkflowTemplate(t));
      if (syncError || !incoming.length) throw new Error('No verified publication');
      const { version } = await upstream.getStatus();
      const files = await mirrorTemplates(this.root, incoming.filter(t => !state.removed.includes(t.id)), fetcher);
      const existing = new Map(state.entries.map(e => [e.template.id, e]));
      for (const [i, template] of files.entries()) {
        const old = existing.get(template.id);
        if (old?.imported) old.template = template;
        else if (!old) state.entries.push({ template, published: !state.syncedAt, imported: true, order: i + 1 });
      }
      state.syncedAt = new Date().toISOString();
      state.version = version;
    });
  }

  save(revision: string, id: string, edit: (current?: WorkflowTemplate) => Promise<{
    changes: Partial<WorkflowTemplate>; published: boolean; order: number;
  }>) {
    return this.change(revision, async state => {
      const entry = state.entries.find(e => e.template.id === id);
      if (id && !entry) throw new LibraryConflict();
      const { changes, published, order } = await edit(entry ? effective(entry) : undefined);
      if (entry) {
        entry.published = published;
        entry.order = order;
        entry.overrides = { ...entry.overrides, ...changes };
      } else {
        const template: WorkflowTemplate = {
          name: '', description: '', category: 'custom', aspectRatio: '9:16', tags: [], nodes: [], edges: [],
          workflowMode: 'agent-remix', ...changes, id: 'local-' + randomUUID(), createdAt: new Date().toISOString(),
        };
        state.entries.push({ template, published, order, imported: false });
      }
    });
  }

  remove(revision: string, id: string) {
    return this.change(revision, async state => {
      const match = state.entries.find(e => e.template.id === id);
      if (!match) throw new LibraryConflict();
      if (match.imported) state.removed.push(id);
      state.entries = state.entries.filter(e => e !== match);
    });
  }
}
