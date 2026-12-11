import type { Client, TopicInfo } from '@pritzlaff/relay-client';
import { Field, Status, useAction } from './ui';

type Props = {
  client: Client | null;
  group: string;
  onGroup: (g: string) => void;
  topics: TopicInfo[];
  onTopics: (t: TopicInfo[]) => void;
  selected?: string;
  onSelect: (t: TopicInfo) => void;
};

export function TopicsPane({ client, group, onGroup, topics, onTopics, selected, onSelect }: Props) {
  const load = useAction();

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
      <p className="muted">Topics appear once something is sent to them.</p>
    </section>
  );
}
