import { useEffect, useState } from 'react';
import type { AdminTopic, Client } from '@pritzlaff/relay-client';
import { ago, formatBytes, permsLabel } from './format';
import { Field, Status, useAction } from './ui';

const lines = (s: string) => s.split('\n').map(l => l.trim()).filter(Boolean);

export function AdminPane({ client }: { client: Client }) {
  const { admin } = client;
  const [url, setUrl] = useState('');
  const [cache, setCache] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [topics, setTopics] = useState<AdminTopic[]>([]);
  const [sel, setSel] = useState<string>();
  const [read, setRead] = useState('');
  const [write, setWrite] = useState('');
  const [addr, setAddr] = useState('');
  const cfg = useAction();
  const list = useAction();
  const keys = useAction();
  const create = useAction();

  const refresh = () => list.run(async () => { setTopics(await admin.topics()); });
  useEffect(() => {
    cfg.run(async () => {
      const c = await admin.config();
      setUrl(c.permissionUrl);
      setCache(String(c.cacheSecs));
      setLoaded(true);
    });
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  function select(t: AdminTopic) {
    setSel(t.address);
    setRead((t.read ?? []).join('\n'));
    setWrite((t.write ?? []).join('\n'));
  }
  const saveKeys = (r: string[], w: string[], clear = false) => keys.run(async () => {
    await admin.setTopicKeys(sel!, 'read', r);
    await admin.setTopicKeys(sel!, 'write', w);
    if (clear) { setRead(''); setWrite(''); }
    await refresh();
    return 'saved';
  });

  return (
    <section className="pane">
      <h2>Admin</h2>
      <Field label="Permission URL" value={url} onChange={setUrl} placeholder="https://…/{topic}/{action}" />
      <Field label="Cache secs" value={cache} onChange={setCache} />
      <div className="row">
        <button disabled={cfg.busy || !loaded} onClick={() => cfg.run(async () => {
          const n = cache.trim() === '' ? NaN : Number(cache);
          if (!Number.isInteger(n) || n < 0 || n > 86400) throw new Error('cacheSecs must be 0–86400');
          await admin.setConfig(url.trim(), n);
          return 'saved';
        })}>Save</button>
      </div>
      <Status a={cfg} />

      <h3>Topics</h3>
      <div className="row"><button disabled={list.busy} onClick={refresh}>Refresh</button></div>
      <Status a={list} />
      <table>
        <thead><tr><th>Topic</th><th>Msgs</th><th>Bytes</th><th>Last</th><th>Perms</th></tr></thead>
        <tbody>
          {topics.map(t => (
            <tr key={t.address} className={t.address === sel ? 'selected' : ''} onClick={() => select(t)}>
              <td>{t.address}</td><td>{t.messages}</td><td>{formatBytes(t.bytes)}</td>
              <td>{ago(t.lastMessageAt)}</td><td>{permsLabel(t)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {sel && (
        <fieldset>
          <legend>{sel}</legend>
          <label className="field"><span>Read (one address per line, * = anyone)</span>
            <textarea rows={4} value={read} onChange={e => setRead(e.target.value)} /></label>
          <label className="field"><span>Write</span>
            <textarea rows={4} value={write} onChange={e => setWrite(e.target.value)} /></label>
          <div className="row">
            <button disabled={keys.busy} onClick={() => saveKeys(lines(read), lines(write))}>Save</button>
            <button disabled={keys.busy} onClick={() => saveKeys([], [], true)}>Use URL</button>
          </div>
          <Status a={keys} />
        </fieldset>
      )}

      <h3>New topic</h3>
      <form className="row" onSubmit={e => { e.preventDefault(); create.run(async () => { await admin.createTopic(addr.trim()); await refresh(); return 'created'; }); }}>
        <input className="grow" value={addr} onChange={e => setAddr(e.target.value)} placeholder="group.topic" aria-label="New topic address" />
        <button type="submit" disabled={create.busy || !addr.trim()}>Create</button>
      </form>
      <Status a={create} />
    </section>
  );
}
