import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { WORKFLOW_TEMPLATE_CATEGORIES, type CanvasDocument, type CanvasNode, type WorkflowTemplate } from '../../shared/types.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { TemplateStore } from '../projects/templates.ts';
import { uploadMedia, type MediaKind } from './template-files.ts';
import { TemplateLibrary, LibraryConflict } from './template-library.ts';

function text(field: unknown, max: number) {
  if (field == null) return '';
  if (typeof field !== 'string' || field.length > max) throw new Error('Invalid field');
  return field.trim();
}

// Whitelist portable workflow fields. Project paths, provider bindings, asset
// references, history and generated results never enter the shared library.
export function shareGraph(graph: Pick<CanvasDocument, 'nodes' | 'edges'>) {
  if (!Array.isArray(graph.nodes) || !graph.nodes.length || graph.nodes.length > 500 ||
      !Array.isArray(graph.edges) || graph.edges.length > 2000) throw new Error('Invalid workflow');
  const ids = new Map<string, string>();
  const nodes = graph.nodes.map(({ type, id, position, data }, index): CanvasNode => {
    if (!['text','script','image','video','director','editor','audio','stage3d'].includes(type) ||
        !Number.isFinite(position.x) || !Number.isFinite(position.y) || typeof id !== 'string' || ids.has(id)) {
      throw new Error('Invalid node');
    }
    const local = 'node-' + index;
    ids.set(id, local);
    return { id: local, type, position: { x: position.x, y: position.y }, data: {
      label: text(data.label, 256) || type, nodeType: type, status: 'idle',
      prompt: text(data.prompt, 32000), negativePrompt: text(data.negativePrompt, 4000),
      dialogueText: text(data.dialogueText, 8000),
      ...(Number.isFinite(data.durationSec) && { durationSec: data.durationSec }),
      ...(typeof data.generateAudio === 'boolean' && { generateAudio: data.generateAudio }),
    } };
  });
  const edges = graph.edges.map((edge, index) => {
    const source = ids.get(edge.source);
    const target = ids.get(edge.target);
    if (!source || !target) throw new Error('Invalid edge');
    return { id: 'edge-' + index, source, target,
      sourceHandle: text(edge.sourceHandle, 128) || null, targetHandle: text(edge.targetHandle, 128) || null };
  });
  return { nodes, edges, nodeCount: nodes.length, workflowMode: 'canvas' as const };
}

async function edit(root: string, form: FormData, projects: ProjectStore, current?: WorkflowTemplate) {
  const field = (key: string, max = 128) => text(form.get(key), max);
  const name = field('name', 256);
  const description = field('description', 12000);
  const category = field('category') as WorkflowTemplate['category'];
  const order = Number(field('order'));
  if (!name || !WORKFLOW_TEMPLATE_CATEGORIES.includes(category) || !Number.isSafeInteger(order) || Math.abs(order) > 999999) {
    throw new Error('Invalid template');
  }
  const changes: Partial<WorkflowTemplate> = {};
  if (current?.name !== name) changes.name = name;
  if (current?.description !== description) changes.description = description;
  if (current?.category !== category) changes.category = category;
  if (!!current?.featured !== form.has('featured')) changes.featured = form.has('featured');
  if (!current) {
    const aspectRatio = field('aspectRatio') as WorkflowTemplate['aspectRatio'];
    if (!['9:16','16:9','1:1','4:3','3:4','21:9'].includes(aspectRatio)) throw new Error('Invalid aspect ratio');
    changes.aspectRatio = aspectRatio;
    const project = field('project');
    const workflow = form.get('workflow');
    if (workflow instanceof File && workflow.size) {
      if (project || workflow.size > (2 << 20)) throw new Error('Invalid workflow file');
      Object.assign(changes, shareGraph(JSON.parse(await workflow.text())));
    } else if (project) {
      const canvas = await projects.getCanvas(project);
      Object.assign(changes, shareGraph(canvas));
    } else if (!field('prompt', 32000) && !description) throw new Error('Provide a prompt or workflow');
  }
  if (form.has('prompt') && (!current || current.workflowMode === 'agent-remix')) {
    const prompt = field('prompt', 32000);
    if (prompt !== (current?.creationPrompt ?? '')) changes.creationPrompt = prompt;
  }
  for (const kind of ['covers', 'videos'] as const) {
    const file = form.get(kind);
    if (file instanceof File && file.size) {
      changes[kind === 'covers' ? 'coverImageUrl' : 'previewVideoUrl'] = await uploadMedia(root, kind, file);
    }
  }
  return { changes, order, published: form.has('published') };
}

export function mountLibrary(api: Hono, root: string, store: TemplateStore, projects: ProjectStore, owner: boolean) {
  const library = new TemplateLibrary(root);
  store.library = library;
  api.get('/templates/media/:kind/:hash', c => library.media(
    c.req.param('kind') as MediaKind, c.req.param('hash'), c.req.raw, owner,
  ));
  if (!owner) return;

  api.get('/template-library', async c => c.json(await library.summary()));
  api.post('/template-library', bodyLimit({ maxSize: 141 << 20 }), async c => {
    try {
      const form = await c.req.raw.formData();
      const result = await library.save(text(form.get('revision'), 64), text(form.get('id'), 128),
        current => edit(root, form, projects, current));
      return c.json(result);
    } catch (error) {
      if (error instanceof LibraryConflict) return c.json({ error: 'Conflict' }, 409);
      return c.json({ error: 'Invalid template or upload' }, 400);
    }
  });
  api.delete('/template-library/:id', async c => {
    try {
      return c.json(await library.remove(c.req.query('revision') ?? '', c.req.param('id')));
    } catch (error) {
      if (error instanceof LibraryConflict) return c.json({ error: 'Conflict' }, 409);
      throw error;
    }
  });
  api.post('/template-library/sync', async c => {
    const { revision } = await c.req.json<{ revision: string }>();
    try {
      return c.json(await library.sync(revision, store.prismCatalog));
    } catch (error) {
      if (error instanceof LibraryConflict) return c.json({ error: 'Conflict' }, 409);
      return c.json({ error: 'Could not verify the new catalog' }, 502);
    }
  });
}
