import { useState } from 'react';
import type { Client, TopicInfo } from '@pritzlaff/relay-client';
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

  return (
    <section className="pane">
      <h2>Groups &amp; topics</h2>
      <Field label="Group" value={group} onChange={onGroup} placeholder="example" />
      <div className="row">
        <button disabled={load.busy} onClick={() => load.run(async () => {
          if (!client) throw new Error('not connected');
          onTopics(await client.listTopics(group.trim()));
        })}>Load topics</button>
      </div>
      <Status a={load} />

      <ul className="topics">
        {topics.map(t => (
          <li key={t.address} className={t.address === selected ? 'selected' : ''} onClick={() => onSelect(t)}>
            <strong>{t.name}</strong>
            <div className="meta">{t.address} · last message {t.lastMessageAt.toLocaleString()}</div>
          </li>
        ))}
        {!topics.length && <li className="muted">no topics loaded</li>}
      </ul>
      <p className="muted">Topics appear once something is sent to them. To send the first message, open it by address.</p>
      <form className="row" onSubmit={e => { e.preventDefault(); if (address.trim()) onSelect({ address: address.trim() }); }}>
        <input className="grow" value={address} onChange={e => setAddress(e.target.value)} placeholder="group.topic" aria-label="Topic address" />
        <button type="submit" disabled={!address.trim()}>Open</button>
      </form>
    </section>
  );
}
