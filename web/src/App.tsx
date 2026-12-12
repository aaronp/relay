import { useEffect, useState } from 'react';
import { connect, privateKeySigner, type Client, type TopicInfo } from '@pritzlaff/relay-client';
import { ConnectionPane } from './ConnectionPane';
import { TopicPane } from './TopicPane';
import { AdminPane } from './AdminPane';
import { TopicsPane } from './TopicsPane';
import { RoomsPane } from './RoomsPane';
import { loadKey, loadSettings, parseRoomLink, saveKey, saveSettings, type Settings } from './session';

export function App() {
  // A room link renders alone, with its own server/db; saved settings stay untouched.
  const [link] = useState(() => parseRoomLink(location.hash));
  return link ? <main className="app focused"><RoomsPane focused server={link.server} db={link.db} /></main> : <FullApp />;
}

function FullApp() {
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [applied, setApplied] = useState(settings); // server/db of the last (re)connect, not the half-typed fields
  const [client, setClient] = useState<Client | null>(null);
  const [connection, setConnection] = useState<'connected' | 'connecting' | 'disconnected'>('disconnected');
  const [notice, setNotice] = useState<string>();
  const [session, setSession] = useState(0); // bump to (re)connect
  const [group, setGroup] = useState('');
  const [topics, setTopics] = useState<TopicInfo[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [selected, setSelected] = useState<{ address: string }>();

  useEffect(() => {
    let cancelled = false;
    let c: Client | undefined;
    setConnection('connecting');
    setApplied(settings);
    // signer built inside the chain so a bad stored key becomes a `connect failed:` notice
    Promise.resolve().then(() => connect({ uri: settings.server, db: settings.db, signer: privateKeySigner(loadKey()) })).then(conn => {
      if (cancelled) return conn.close();
      c = conn;
      setClient(conn);
      conn.admin.isAdmin().then(a => !cancelled && setIsAdmin(a), () => {});
      setConnection('connected');
      setNotice(undefined);
      conn.closed.then(() => {
        if (cancelled) return;
        setClient(null);
        setIsAdmin(false);
        setConnection('disconnected');
        setNotice('connection closed — click Reconnect');
      });
    }, e => {
      if (cancelled) return;
      setConnection('disconnected');
      setNotice(`connect failed: ${e instanceof Error ? e.message : e}`);
    });
    return () => { cancelled = true; c?.close(); setClient(null); setIsAdmin(false); };
    // settings changes apply on Reconnect, not on every keystroke
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  return (
    <main className="app">
      <ConnectionPane
        settings={settings}
        onSettings={s => { setSettings(s); saveSettings(s); }}
        address={client?.address}
        connection={connection}
        notice={notice}
        onReconnect={() => setSession(n => n + 1)}
        onReplaceKey={hex => { saveKey(hex); setSession(n => n + 1); }}
      />
      <TopicsPane
        client={client}
        group={group}
        onGroup={setGroup}
        topics={topics}
        onTopics={setTopics}
        selected={selected?.address}
        onSelect={setSelected}
      />
      {/* key: per-topic state (messages, late Pull results, statuses) never leaks into another topic */}
      <TopicPane key={selected?.address} client={client} topic={selected} />
      <RoomsPane server={applied.server} db={applied.db} />
      {client && isAdmin && <AdminPane client={client} />}
    </main>
  );
}
