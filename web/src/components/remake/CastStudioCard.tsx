import { useEffect, useId, useRef, useState, type DragEvent, type ReactNode } from 'react';
import Check from 'open-design-ui/icons/check-line';
import ImagePlus from 'open-design-ui/icons/image-add-line';
import Search from 'open-design-ui/icons/search-line';
import Sparkles from 'open-design-ui/icons/sparkling-2-line';
import UserRound from 'open-design-ui/icons/user-line';
import Wand2 from 'open-design-ui/icons/magic-line';
import { Button } from 'open-design-ui/button';
import { cn } from 'open-design-ui/cn';
import { Tabs, TabsIndicator, TabsList, TabsTrigger } from 'open-design-ui/tabs';
import type { RemakeLibraryItem } from '@shared/remake-types';
import { formatCopy, remakeApi, remakeErrorMessage } from '../../api/remake';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';
import { trackUiClick } from '../../tracking/tracert';
import { SelectDropdown } from '../common/SelectDropdown';
import './remake.css';

export type CastSelection =
  | { kind: 'upload'; file: File; previewUrl: string; name: string }
  | { kind: 'library'; item: RemakeLibraryItem }
  | { kind: 'generated'; item: RemakeLibraryItem };

export function castImageUrl(selection: CastSelection | null): string | null {
  if (!selection) return null;
  return selection.kind === 'upload' ? selection.previewUrl : selection.item.imageUrl;
}

export function castDisplayName(selection: CastSelection | null): string {
  if (!selection) return '';
  return selection.kind === 'upload' ? selection.name : selection.item.name;
}

/** Fields the session and swap-actor endpoints expect for the chosen lead. */
export function castRequestFields(selection: CastSelection): {
  actorPhotoFile?: File;
  libraryItemId?: string;
} {
  return selection.kind === 'upload'
    ? { actorPhotoFile: selection.file }
    : { libraryItemId: selection.item.id };
}

export interface DropzoneProps {
  icon: ReactNode;
  title: string;
  dropTitle: string;
  hint: string;
  compact?: boolean;
  disabled?: boolean;
  testId?: string;
  onOpen: () => void;
  onFile: (file: File) => void;
}

export function Dropzone({
  icon,
  title,
  dropTitle,
  hint,
  compact = false,
  disabled = false,
  testId,
  onOpen,
  onFile,
}: DropzoneProps) {
  const [dragging, setDragging] = useState(false);

  const handleDragOver = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (!disabled) setDragging(true);
  };

  return (
    <Button
      type="button"
      variant="plain"
      className={cn('rmk-drop', compact && 'rmk-drop-compact')}
      data-dragging={dragging}
      data-testid={testId}
      disabled={disabled}
      onClick={onOpen}
      onDragEnter={handleDragOver}
      onDragOver={handleDragOver}
      onDragLeave={(event) => {
        // Moving across the label spans fires dragleave on the button itself.
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        const file = event.dataTransfer.files?.[0];
        if (file && !disabled) onFile(file);
      }}
    >
      <span className="rmk-drop-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="rmk-drop-title">{dragging ? dropTitle : title}</span>
      <span className="rmk-drop-hint">{hint}</span>
    </Button>
  );
}

type CastTab = 'upload' | 'library' | 'generate';
type LibraryKindFilter = 'character' | 'all';

interface LibraryState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  items: RemakeLibraryItem[];
}

const MAX_PORTRAIT_MB = 20;
const PORTRAIT_ACCEPT = 'image/jpeg,image/png,image/webp';

const STYLE_OPTIONS = [
  {
    id: 'realistic',
    hint: 'Photorealistic contemporary urban drama look, natural skin texture, soft cinematic key light.',
  },
  {
    id: 'guofeng',
    hint: 'Chinese period costume drama look, traditional hanfu wardrobe and hairstyle, soft painterly light.',
  },
  {
    id: 'cyber',
    hint: 'Cyberpunk neon look, teal and magenta rim light, futuristic streetwear.',
  },
  {
    id: 'film',
    hint: '35mm film still look, subtle grain, warm halation, shallow depth of field.',
  },
] as const;

type StyleId = (typeof STYLE_OPTIONS)[number]['id'];

export interface CastStudioCardProps {
  value: CastSelection | null;
  onChange: (next: CastSelection | null) => void;
  /** Suggested one-line description for the AI tab, e.g. a sample's lead hint. */
  promptHint?: string;
  imageModel?: string;
  onImageModelChange?: (modelId: string) => void;
  disabled?: boolean;
}

export function CastStudioCard({
  value,
  onChange,
  promptHint,
  imageModel,
  onImageModelChange,
  disabled = false,
}: CastStudioCardProps) {
  const t = useI18n();
  const c = t.remake.cast;
  const models = useAppStore((s) => s.models);
  const descriptionId = useId();
  const [localImageModel, setLocalImageModel] = useState(imageModel ?? '');
  const activeImageModel = imageModel !== undefined ? imageModel : localImageModel;
  const setImageModelValue = (next: string) => {
    if (onImageModelChange) onImageModelChange(next);
    else setLocalImageModel(next);
  };
  const imageModels = models.filter((m) => m.modality === 'image');
  const imageModelOptions = [
    { value: '', label: t.remake.launch.modelsDefault },
    ...imageModels.map((m) => ({
      value: m.id,
      label: m.displayName,
    })),
  ];

  const [tab, setTab] = useState<CastTab>(() =>
    value?.kind === 'library' ? 'library' : value?.kind === 'generated' ? 'generate' : 'upload',
  );
  const [uploadError, setUploadError] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<LibraryKindFilter>('character');
  const [library, setLibrary] = useState<LibraryState>({ status: 'idle', items: [] });
  const [reloadKey, setReloadKey] = useState(0);

  const [description, setDescription] = useState('');
  const [styleId, setStyleId] = useState<StyleId>('realistic');
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);

  const fileRef = useRef<HTMLInputElement | null>(null);
  const uploadUrlRef = useRef<string | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (uploadUrlRef.current) URL.revokeObjectURL(uploadUrlRef.current);
      uploadUrlRef.current = null;
    };
  }, []);

  const commit = (next: CastSelection | null) => {
    const keep = next?.kind === 'upload' ? next.previewUrl : null;
    if (uploadUrlRef.current && uploadUrlRef.current !== keep) URL.revokeObjectURL(uploadUrlRef.current);
    uploadUrlRef.current = keep;
    onChange(next);
  };

  const pickPortrait = (file: File) => {
    const typeOk = /^image\/(jpeg|png|webp)$/.test(file.type) || /\.(jpe?g|png|webp)$/i.test(file.name);
    if (!typeOk) {
      setUploadError(c.uploadBadType);
      return;
    }
    if (file.size > MAX_PORTRAIT_MB * 1024 * 1024) {
      setUploadError(formatCopy(c.uploadTooLarge, { maxMb: MAX_PORTRAIT_MB }));
      return;
    }
    setUploadError(null);
    commit({
      kind: 'upload',
      file,
      previewUrl: URL.createObjectURL(file),
      name: file.name.replace(/\.[^.]+$/, '') || c.uploadedName,
    });
  };

  useEffect(() => {
    if (tab !== 'library') return undefined;
    const controller = new AbortController();
    setLibrary((prev) => ({ ...prev, status: 'loading' }));
    const timer = window.setTimeout(
      () => {
        remakeApi
          .listLibrary({ kind: kind === 'all' ? undefined : 'character', q: query }, controller.signal)
          .then((result) => {
            // An entry with neither a picture nor a description cannot become a lead.
            const usable = result.items.filter((item) => item.imageUrl || item.prompt.trim());
            setLibrary({ status: 'ready', items: usable });
          })
          .catch(() => {
            if (!controller.signal.aborted) setLibrary({ status: 'error', items: [] });
          });
      },
      query.trim() ? 250 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [tab, kind, query, reloadKey]);

  const handleGenerate = async () => {
    const text = description.trim();
    if (!text || generating || disabled) return;
    trackUiClick('remake', 'generate_cast', { option_value: styleId });
    setGenerating(true);
    setGenerateError(null);
    try {
      const style = STYLE_OPTIONS.find((option) => option.id === styleId);
      const result = await remakeApi.generateCast({
        description: text,
        aspectRatio: '9:16',
        styleHint: style?.hint,
        imageModel: activeImageModel || undefined,
      });
      if (!aliveRef.current) return;
      commit({ kind: 'generated', item: result.item });
      setReloadKey((key) => key + 1);
    } catch (err) {
      if (aliveRef.current) {
        setGenerateError(remakeErrorMessage(err, c.generateFailed, t.remake.errors));
      }
    } finally {
      if (aliveRef.current) setGenerating(false);
    }
  };

  const styleLabels: Record<StyleId, string> = {
    realistic: c.styleRealistic,
    guofeng: c.styleGuofeng,
    cyber: c.styleCyber,
    film: c.styleFilm,
  };

  const selectedLibraryId = value && value.kind !== 'upload' ? value.item.id : null;
  const generated = value?.kind === 'generated' ? value.item : null;
  const selectedNote = (
    <span className="rmk-note" data-tone="success">
      <span className="rmk-dot" data-tone="success" aria-hidden="true" />
      {c.selected}
    </span>
  );

  const renderLibraryBody = () => {
    if (library.status === 'error') {
      return (
        <div className="rmk-empty" role="alert">
          <span className="rmk-empty-title">{c.libraryFailed}</span>
          <Button
            type="button"
            variant="secondary"
            size="md"
            className="rmk-empty-action"
            onClick={() => setReloadKey((key) => key + 1)}
          >
            {t.remake.launch.retry}
          </Button>
        </div>
      );
    }
    if (library.items.length === 0 && library.status !== 'ready') {
      return (
        <div className="rmk-lib-grid" aria-busy="true" aria-label={c.libraryLoading}>
          {Array.from({ length: 6 }, (_, index) => (
            <div key={index} className="rmk-skel rmk-skel-tile" />
          ))}
        </div>
      );
    }
    if (library.items.length === 0) {
      return query.trim() ? (
        <div className="rmk-empty">
          <span className="rmk-empty-title">{formatCopy(c.libraryNoMatch, { q: query.trim() })}</span>
        </div>
      ) : (
        <div className="rmk-empty">
          <span className="rmk-empty-title">{c.libraryEmpty}</span>
          <span className="rmk-empty-hint">{c.libraryEmptyHint}</span>
          <Button
            type="button"
            variant="secondary"
            size="md"
            className="rmk-empty-action"
            icon={<Wand2 size={13} aria-hidden="true" />}
            onClick={() => setTab('generate')}
          >
            {c.libraryGoGenerate}
          </Button>
        </div>
      );
    }
    const selectedWithoutImage = library.items.some(
      (item) => item.id === selectedLibraryId && !item.imageUrl,
    );
    return (
      <>
        <div className="rmk-lib-grid" data-testid="remake-cast-library">
          {library.items.map((item) => {
            const selected = item.id === selectedLibraryId;
            const name = item.name || c.unnamed;
            return (
              <Button
                key={item.id}
                type="button"
                variant="plain"
                className="rmk-lib-item"
                aria-pressed={selected}
                disabled={disabled}
                title={item.imageUrl ? name : `${name} · ${c.libraryNoImage}`}
                onClick={() => commit({ kind: 'library', item })}
              >
                <span className="rmk-lib-thumb">
                  {item.imageUrl ? (
                    <img src={item.imageUrl} alt="" loading="lazy" />
                  ) : (
                    <span className="rmk-lib-initial" aria-hidden="true">
                      {name.slice(0, 1).toUpperCase()}
                    </span>
                  )}
                  {selected && (
                    <span className="rmk-check" aria-hidden="true">
                      <Check size={13} />
                    </span>
                  )}
                </span>
                <span className="rmk-lib-name">{name}</span>
              </Button>
            );
          })}
        </div>
        <span className="rmk-section-sub">
          {selectedWithoutImage
            ? c.libraryNoImage
            : formatCopy(c.libraryCount, { n: library.items.length })}
        </span>
      </>
    );
  };

  return (
    <div className="rmk-cast" data-testid="remake-cast-studio">
      <Tabs variant="pill" size="md" value={tab} onValueChange={(next) => setTab(next as CastTab)}>
        <TabsList aria-label={c.tabsLabel}>
          <TabsIndicator />
          <TabsTrigger value="upload">{c.tabUpload}</TabsTrigger>
          <TabsTrigger value="library">{c.tabLibrary}</TabsTrigger>
          <TabsTrigger value="generate">{c.tabGenerate}</TabsTrigger>
        </TabsList>
      </Tabs>

      {tab === 'upload' && (
        <div className="rmk-stack">
          <input
            ref={fileRef}
            type="file"
            hidden
            accept={PORTRAIT_ACCEPT}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.currentTarget.value = '';
              if (file) pickPortrait(file);
            }}
          />
          {value?.kind === 'upload' ? (
            <div className="rmk-file">
              <div className="rmk-file-thumb rmk-portrait">
                <img src={value.previewUrl} alt="" />
              </div>
              <div className="rmk-file-meta">
                <span className="rmk-file-name">{value.name}</span>
                {selectedNote}
                <div className="rmk-file-actions">
                  <Button
                    type="button"
                    variant="secondary"
                    size="md"
                    disabled={disabled}
                    onClick={() => fileRef.current?.click()}
                  >
                    {c.uploadReplace}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="md"
                    disabled={disabled}
                    onClick={() => commit(null)}
                  >
                    {c.uploadRemove}
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <Dropzone
              compact
              icon={<ImagePlus size={20} />}
              title={c.uploadTitle}
              dropTitle={t.remake.launch.uploadDropNow}
              hint={c.uploadHint}
              disabled={disabled}
              testId="remake-cast-drop"
              onOpen={() => fileRef.current?.click()}
              onFile={pickPortrait}
            />
          )}
          {uploadError && (
            <p className="rmk-note" data-tone="danger" role="alert">
              {uploadError}
            </p>
          )}
        </div>
      )}

      {tab === 'library' && (
        <div className="rmk-stack">
          <div className="rmk-lib-bar">
            <label className="rmk-field rmk-field-sm rmk-lib-search">
              <Search size={14} aria-hidden="true" />
              <input
                type="text"
                value={query}
                placeholder={c.librarySearch}
                aria-label={c.librarySearch}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <div className="rmk-chips" role="group" aria-label={c.kindLabel}>
              <Button
                type="button"
                variant="plain"
                className="rmk-chip"
                aria-pressed={kind === 'character'}
                onClick={() => setKind('character')}
              >
                <UserRound size={13} aria-hidden="true" />
                {c.kindCharacter}
              </Button>
              <Button
                type="button"
                variant="plain"
                className="rmk-chip"
                aria-pressed={kind === 'all'}
                onClick={() => setKind('all')}
              >
                {c.kindAll}
              </Button>
            </div>
          </div>
          {renderLibraryBody()}
        </div>
      )}

      {tab === 'generate' && (
        <div className="rmk-gen">
          <div className="rmk-gen-form">
            <div className="rmk-stack">
              <span className="rmk-label" id={descriptionId}>
                {c.generateLabel}
              </span>
              <label className="rmk-field">
                <Sparkles size={16} aria-hidden="true" />
                <input
                  type="text"
                  value={description}
                  maxLength={400}
                  placeholder={c.generatePlaceholder}
                  aria-labelledby={descriptionId}
                  disabled={generating || disabled}
                  onChange={(event) => setDescription(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      void handleGenerate();
                    }
                  }}
                  data-testid="remake-cast-prompt"
                />
              </label>
              {promptHint && !description.trim() && (
                <div className="rmk-chips">
                  <Button
                    type="button"
                    variant="plain"
                    className="rmk-chip"
                    disabled={generating || disabled}
                    onClick={() => setDescription(promptHint)}
                  >
                    {promptHint}
                  </Button>
                </div>
              )}
            </div>

            <div className="rmk-stack">
              <span className="rmk-label">{c.styleLabel}</span>
              <div className="rmk-chips" role="group" aria-label={c.styleLabel}>
                {STYLE_OPTIONS.map((option) => (
                  <Button
                    key={option.id}
                    type="button"
                    variant="plain"
                    className="rmk-chip"
                    aria-pressed={styleId === option.id}
                    disabled={generating || disabled}
                    onClick={() => setStyleId(option.id)}
                  >
                    {styleLabels[option.id]}
                  </Button>
                ))}
              </div>
            </div>

            {imageModels.length > 0 && (
              <div className="rmk-stack">
                <span className="rmk-label">{c.modelLabel}</span>
                <SelectDropdown
                  size="md"
                  className="rmk-model-select"
                  value={activeImageModel}
                  onValueChange={setImageModelValue}
                  disabled={generating || disabled}
                  ariaLabel={c.modelLabel}
                  options={imageModelOptions}
                  testId="remake-cast-model-select"
                />
              </div>
            )}

            <div className="rmk-row">
              <Button
                type="button"
                variant="secondary"
                size="lg"
                loading={generating}
                disabled={!description.trim() || disabled}
                icon={<Wand2 size={14} aria-hidden="true" />}
                onClick={() => void handleGenerate()}
                data-testid="remake-cast-generate"
              >
                {generated ? c.regenerate : c.generate}
              </Button>
            </div>

            <div aria-live="polite">
              {generating ? (
                <p className="rmk-note">
                  <span className="rmk-dot" data-tone="running" aria-hidden="true" />
                  {c.generating}
                </p>
              ) : generateError ? (
                <p className="rmk-note" data-tone="danger" role="alert">
                  {generateError}
                </p>
              ) : generated ? (
                <p className="rmk-note" data-tone="success">
                  <span className="rmk-dot" data-tone="success" aria-hidden="true" />
                  {c.generatedNote}
                </p>
              ) : null}
            </div>
          </div>

          <div
            className={cn('rmk-gen-frame', generating && 'rmk-skel')}
            data-state={generating ? 'busy' : generated?.imageUrl ? 'ready' : 'empty'}
          >
            {!generating && generated?.imageUrl ? (
              <img src={generated.imageUrl} alt={generated.name} data-testid="remake-cast-portrait" />
            ) : !generating ? (
              <span>{c.generateEmpty}</span>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
