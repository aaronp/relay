import { useEffect, useState } from 'react';
import type { Client, TopicInfo } from '@pritzlaff/relay-client';
import { shortAddr } from './format';
import { Field, Status, useAction } from './ui';

type Props = {
  client: Client | null;
  group: string;
  onGroup: (g: string) => void;
  topics: TopicInfo[];
  onTopics: (t: TopicInfo[]) => void;
  selected?: string;
  /** A loaded topic, or just an address typed in (which may not exist yet). */
  onSelect: (t: { address: string }) => void;
};

export function TopicsPane({ client, group, onGroup, topics, onTopics, selected, onSelect }: Props) {
  const load = useAction();
  const [address, setAddress] = useState('');
  const refresh = () => load.run(async () => {
    if (!client) throw new Error('not connected');
    onTopics(await client.listTopics());
  });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (client) void refresh(); else onTopics([]); }, [client]);
  const f = group.trim().toLowerCase();
  const shown = f ? topics.filter(t => t.address.includes(f)) : topics;

  return (
    <section className="pane">
      <h2>Topics</h2>
      <Field label="Filter" value={group} onChange={onGroup} placeholder="group or topic" />
      <div className="row">
        <button disabled={load.busy || !client} onClick={refresh}>Refresh</button>
      </div>
      <Status a={load} />

      <ul className="topics">
        {shown.map(t => (
          <li key={t.address} className={t.address === selected ? 'selected' : ''} onClick={() => onSelect(t)}>
            <strong>{t.shared ? shortAddr(t.address) : t.address}</strong>{t.shared && <span className="badge no">shared</span>}
            <div className="meta">last message {t.lastMessageAt.toLocaleString()}</div>
          </li>
        ))}
        {!shown.length && <li className="muted">{topics.length ? 'no matching topics' : 'no topics yet'}</li>}
      </ul>
      <p className="muted">Topics appear once something is sent to them. To send the first message, open it by address.</p>
      <form className="row" onSubmit={e => { e.preventDefault(); if (address.trim()) onSelect({ address: address.trim() }); }}>
        <input className="grow" value={address} onChange={e => setAddress(e.target.value)} placeholder="group.topic" aria-label="Topic address" />
        <button type="submit" disabled={!address.trim()}>Open</button>
      </form>
    </section>
  );
}
