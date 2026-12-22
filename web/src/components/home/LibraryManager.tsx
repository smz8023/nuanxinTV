import { useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import type { LibraryItem, LibrarySummary } from '@shared/template-library';
import { ApiError, api } from '../../api/client';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';
import { LazyStyle } from '../common/LazyStyle';
import styles from './library-manager.css?inline';

const library = api.templateLibrary;

function TemplateFields({ item }: { item?: LibraryItem }) {
  const copy = useI18n().library;
  const projects = useAppStore(s => s.projects);
  const [hasFile, setHasFile] = useState(false);
  const [project, setProject] = useState('');
  return <>
    <input type="hidden" name="id" value={item?.id ?? ''} />
    <label>{copy.name}<input name="name" required maxLength={256} defaultValue={item?.name} /></label>
    <div className="otv-library-columns">
      <label>{copy.category}
        <select name="category" defaultValue={item?.category ?? 'custom'}>
          {Object.entries(copy.categories).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </label>
      <label>{copy.order}<input type="number" name="order" min={-999999} max={999999} required defaultValue={item?.order ?? 0} /></label>
    </div>
    <label>{copy.description}<textarea name="description" rows={3} maxLength={12000} defaultValue={item?.description} /></label>
    {!item && <>
      <div className="otv-library-columns">
        <label>{copy.aspect}
          <select name="aspectRatio">
            {['9:16', '16:9', '1:1', '4:3', '3:4', '21:9'].map(ratio => <option key={ratio}>{ratio}</option>)}
          </select>
        </label>
        <label>{copy.project}
          <select name="project" value={project} disabled={hasFile} onChange={e => setProject(e.target.value)}>
            <option value="">{copy.emptyProject}</option>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
      </div>
      <label>{copy.workflow}<input type="file" name="workflow" accept=".json" disabled={!!project}
        onChange={e => setHasFile(!!e.target.files?.length)} /></label>
      <p className="otv-muted">{copy.sourceHelp}</p>
    </>}
    {!project && !hasFile && (!item || item.workflowMode === 'agent-remix') && (
      <label>{copy.prompt}<textarea name="prompt" rows={3} maxLength={32000} defaultValue={item?.creationPrompt} /></label>
    )}
    <div className="otv-library-columns">
      <label>{copy.cover}
        <input type="file" name="covers" accept="image/png,image/jpeg,image/webp" />
        {item?.coverImageUrl && <img src={item.coverImageUrl} alt={item.name} />}
      </label>
      <label>{copy.video}
        <input type="file" name="videos" accept="video/mp4" />
        {item?.previewVideoUrl && <video src={item.previewVideoUrl} preload="none" controls playsInline />}
      </label>
    </div>
    <div className="otv-library-row">
      <label><input type="checkbox" name="featured" defaultChecked={item?.featured} /> {copy.featured}</label>
      <label><input type="checkbox" name="published" defaultChecked={item?.published} /> {copy.publish}</label>
    </div>
  </>;
}

export default function LibraryManager({ close }: { close: () => void }) {
  const { library: copy, app } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<LibrarySummary>();
  const [selected, select] = useState<string>();
  const [search, setSearch] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState('all');
  const item = data?.items.find(row => row.id === selected);
  const visible = data?.items.filter(row =>
    (filter === 'all' || row.published === (filter === 'live')) && row.name.toLowerCase().includes(search.trim().toLowerCase()));

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    let active = true;
    void library.read().then(result => {
      if (active) setData(result);
    }, () => { if (active) setStatus(copy.loadFailed); });
    return () => { active = false; el.close(); };
  }, [copy.loadFailed]);

  function choose(id?: string) {
    select(id);
    setConfirm(false);
    setStatus('');
  }

  async function run(action: 'sync' | 'remove' | 'save' | 'read', form?: FormData) {
    if (busy || (!data && action !== 'read')) return;
    setBusy(true);
    setStatus(action === 'sync' ? copy.syncing : '');
    try {
      const next = action === 'read' ? await library.read()
        : action === 'sync' ? await library.sync(data!.revision)
          : action === 'remove' ? await library.remove(item!.id, data!.revision) : await library.save(form!);
      setData(next);
      choose();
      setStatus(({ sync: copy.synced, remove: copy.removed, save: copy.saved, read: '' })[action]);
      await useAppStore.getState().refreshTemplates();
    } catch (error) {
      setStatus(error instanceof ApiError && error.status === 409 ? copy.conflict
        : action === 'sync' ? copy.syncFailed : action === 'read' ? copy.loadFailed : copy.failed);
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} className="otv-library" aria-label={copy.manage}
      onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
      <LazyStyle id="otv-library-manager" css={styles} />
      <header className="otv-library-row">
        <h2>{selected === undefined ? copy.manage : item?.name ?? copy.create}</h2>
        <Button variant="ghost" disabled={busy} onClick={close}>{app.close}</Button>
      </header>
      <div role="status">{status}</div>
      {selected === undefined ? <>
        <div className="otv-library-row">
          <input type="search" placeholder={app.search} aria-label={app.search} value={search} onChange={e => setSearch(e.target.value)} />
          <select value={filter} aria-label={copy.publish} onChange={e => setFilter(e.target.value)}>
            <option value="all">{data?.items.length ?? 0} {copy.count}</option>
            <option value="live">{copy.live}</option>
            <option value="draft">{copy.draft}</option>
          </select>
          <Button variant="ghost" disabled={busy} onClick={() => void run('read')}>{app.refresh}</Button>
          <Button variant="secondary" disabled={busy || !data} onClick={() => void run('sync')}>{copy.sync}</Button>
          <Button variant="primary" data-testid="library-new" disabled={busy || !data} onClick={() => choose('')}>{copy.create}</Button>
        </div>
        <p className="otv-muted">{copy.syncHelp} {data?.syncedAt && <span>{copy.lastSync} · {new Date(data.syncedAt).toLocaleString()}</span>}</p>
        <div className="otv-library-scroll">
          {visible?.length === 0 && <p>{copy.empty}</p>}
          {visible?.map(row => (
            <Button key={row.id} className="otv-library-item" variant="ghost" disabled={busy} onClick={() => choose(row.id)}>
              {row.coverImageUrl && <img loading="lazy" src={row.coverImageUrl} alt="" />}
              <strong>{row.name}</strong>
              <span>{copy.categories[row.category]}</span>
              <span>{row.featured && '★ '}{row.order}</span>
              <span className={row.published ? 'otv-library-live' : 'otv-muted'}>{row.published ? copy.live : copy.draft}</span>
            </Button>
          ))}
        </div>
      </> : (
        <form onSubmit={event => { event.preventDefault(); void run('save', new FormData(event.currentTarget)); }}>
          <input type="hidden" name="revision" value={data?.revision} />
          <div className="otv-library-scroll">
            <TemplateFields item={item} />
          </div>
          <footer className="otv-library-row">
            {item && <Button type="button" variant="ghost" disabled={busy}
              onClick={() => confirm ? void run('remove') : setConfirm(true)}>{confirm ? copy.remove : app.delete}</Button>}
            <Button type="button" variant="secondary" disabled={busy} onClick={() => choose()}>{app.cancel}</Button>
            <Button type="submit" variant="primary" disabled={busy}>{app.save}</Button>
          </footer>
        </form>
      )}
    </dialog>
  );
}
