import { useEffect, useState } from 'react';
import type { AdminTopic, Client, Kind, Limits } from '@pritzlaff/relay-client';
import { ago, formatBytes, permsLabel } from './format';
import { Field, Status, useAction } from './ui';

const KINDS: Kind[] = ['permissioned', 'shared'];
const LIMIT_FIELDS: (keyof Limits)[] = ['maxPayload', 'perMinute', 'maxStoredBytes', 'retentionSecs'];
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
  const [limits, setLimits] = useState<Record<Kind, Record<keyof Limits, string>>>();
  const [usage, setUsage] = useState<Awaited<ReturnType<typeof admin.usage>>>();
  const lim = useAction();
  const loadLimits = () => lim.run(async () => {
    const l = await client.limits();
    setUsage(await admin.usage());
    setLimits(Object.fromEntries(KINDS.map(k => [k, Object.fromEntries(LIMIT_FIELDS.map(f => [f, String(l[k][f])]))])) as any);
  });
  const saveLimits = (k: Kind) => lim.run(async () => {
    const v = Object.fromEntries(LIMIT_FIELDS.map(f => {
      const s = limits![k][f].trim();
      const n = s === '' ? NaN : Number(s);
      const max = f === 'maxStoredBytes' ? Number.MAX_SAFE_INTEGER : 4294967295;
      if (n > max) throw new Error(`${f} must be at most ${max}`);
      if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${f} must be an integer of 0 or more`);
      return [f, n];
    })) as Limits;
    await admin.setLimits(k, v);
    return `${k} saved`;
  });

  const refresh = () => list.run(async () => { setTopics(await admin.topics()); });
  useEffect(() => {
    cfg.run(async () => {
      const c = await admin.config();
      setUrl(c.permissionUrl);
      setCache(String(c.cacheSecs));
      setLoaded(true);
    });
    refresh();
    loadLimits();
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

      <h3>Limits</h3>
      <p className="muted">0 = unlimited (retention: forever).</p>
      {limits && KINDS.map(k => (
        <fieldset key={k}>
          <legend>{k}{usage && ` · ${usage[k].count} this minute · ${formatBytes(usage[k].storedBytes)} stored`}</legend>
          <div className="limits">
            {LIMIT_FIELDS.map(f => (
              <Field key={f} label={f} value={limits[k][f]}
                onChange={v => setLimits({ ...limits, [k]: { ...limits[k], [f]: v } })} />
            ))}
          </div>
          <div className="row"><button disabled={lim.busy} onClick={() => saveLimits(k)}>Save</button></div>
        </fieldset>
      ))}
      <div className="row"><button disabled={lim.busy} onClick={loadLimits}>Refresh</button></div>
      <Status a={lim} />

      <h3>New topic</h3>
      <form className="row" onSubmit={e => { e.preventDefault(); create.run(async () => { await admin.createTopic(addr.trim()); await refresh(); return 'created'; }); }}>
        <input className="grow" value={addr} onChange={e => setAddr(e.target.value)} placeholder="group.topic" aria-label="New topic address" />
        <button type="submit" disabled={create.busy || !addr.trim()}>Create</button>
      </form>
      <Status a={create} />
    </section>
  );
}
