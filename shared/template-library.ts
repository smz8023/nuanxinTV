import type { WorkflowTemplate } from './types.ts';

export type LibraryItem = Pick<WorkflowTemplate, 'id' | 'name' | 'description' | 'category' | 'aspectRatio' |
  'coverImageUrl' | 'previewVideoUrl' | 'featured' | 'workflowMode' | 'creationPrompt' | 'nodeCount'> & {
  order: number;
  published: boolean;
  imported: boolean;
};

export interface LibrarySummary {
  items: LibraryItem[];
  syncedAt: string | null;
  version: string | null;
  revision: string;
}
