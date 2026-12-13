import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { connect, privateKeySigner, type Client, type Limits, type Message, type SharedTopic } from '@pritzlaff/relay-client';
import { displayBody, formatBytes, shortAddr } from './format';
import { loadChatKey, newChatKey, parseRoomLink, randomCode, randomPhrase, roomLink } from './session';
import { Field, Status, useAction } from './ui';

export function RoomsPane({ server, db, focused }: { server: string; db: string; focused?: boolean }) {
  const initial = focused ? parseRoomLink(location.hash) : null;
  const [client, setClient] = useState<Client | null>(null);
  const [phrase, setPhrase] = useState(initial?.phrase ?? '');
  const [code, setCode] = useState(initial?.code ?? '');
  const [room, setRoom] = useState<{ topic: SharedTopic; phrase: string; code: string; me: string }>();
  const [messages, setMessages] = useState<Message[]>([]);
  const [limits, setLimits] = useState<Limits>();
  const [text, setText] = useState('');
  const [qr, setQr] = useState('');
  const join = useAction();
  const send = useAction();
  const copy = useAction();
  const current = useRef<Client | null>(null); // the live client; a join for any other one is stale
  const end = useRef<HTMLLIElement>(null);

  // Own unproven connection, independent of the main one.
  useEffect(() => {
    let cancelled = false;
    let c: Client | undefined;
    setRoom(undefined);
    join.run(async () => {
      const conn = await connect({ uri: server, db });
      if (cancelled) return conn.close();
      c = conn;
      current.current = conn;
      setClient(conn);
      conn.closed.then(() => {
        if (cancelled) return;
        current.current = null;
        setClient(null);
        join.setError('connection lost — reload');
      });
      conn.limits().then(l => !cancelled && setLimits(l.shared), () => {});
    });
    return () => { cancelled = true; current.current = null; c?.close(); setClient(null); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server, db]);

  // Follow the joined room.
  useEffect(() => {
    if (!room) return;
    setMessages([]);
    return room.topic.watch(m => setMessages(prev => [...prev, m]), e => join.setError(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room]);
  useEffect(() => { end.current?.scrollIntoView?.({ block: 'end' }); }, [messages]);

  const link = room ? roomLink(location.origin + location.pathname, { phrase: room.phrase, code: room.code, server, db }) : '';
  useEffect(() => {
    if (!link) return setQr('');
    let stale = false;
    QRCode.toDataURL(link, { margin: 1, width: 200 }).then(u => !stale && setQr(u), () => {});
    return () => { stale = true; };
  }, [link]);

  const doJoin = (p = phrase, c = code) => join.run(async () => {
    if (!client) throw new Error('not connected');
    const key = loadChatKey();
    const identity = privateKeySigner(key);
    const topic = await client.shared(p.trim(), { code: c.trim(), identity });
    if (current.current !== client) return;
    setRoom({ topic, phrase: p.trim(), code: c.trim(), me: identity.address });
  });
  // Focused link: join once connected.
  const auto = useRef(false);
  useEffect(() => {
    if (initial?.phrase && client && !auto.current) { auto.current = true; void doJoin(initial.phrase, initial.code); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  const sendIt = () => send.run(async () => { await room!.topic.send(text); setText(''); });
  const lower = (s: string) => s.toLowerCase();

  return (
    <section className={focused ? 'pane focused' : 'pane'}>
      <h2>Rooms</h2>
      {focused && <a href={location.origin + location.pathname}>open full app</a>}
      <form onSubmit={e => { e.preventDefault(); void doJoin(); }}>
        <Field label="Phrase" value={phrase} onChange={setPhrase} />
        <Field label="Code (optional)" value={code} onChange={setCode} />
        <div className="row">
          <button type="button" onClick={() => { setPhrase(randomPhrase()); setCode(randomCode()); }}>Generate</button>
          <button type="submit" disabled={join.busy || !client || !phrase.trim()}>Join</button>
          {join.busy && <span className="muted">deriving…</span>}
        </div>
      </form>
      <Status a={join} />

      {room && (
        <>
          <div className="meta">
            room <code>{shortAddr(room.topic.address)}</code> · you are <code>{shortAddr(room.me)}</code>
            {' '}<button onClick={() => { newChatKey(); void doJoin(room.phrase, room.code); }}>New identity</button>
          </div>
          <ul className="messages chat">
            {messages.map(m => (
              <li key={String(m.id)}>
                <span className="time">{m.sentAt.toLocaleTimeString()}</span>
                <span className="sender">{lower(m.publicKey) === lower(room.me) ? 'you' : shortAddr(m.publicKey)}</span>
                <span className="text">{displayBody(m)}</span>
              </li>
            ))}
            <li ref={end} />
          </ul>
          <form className="row" onSubmit={e => { e.preventDefault(); if (text) void sendIt(); }}>
            <input className="grow" value={text} onChange={e => setText(e.target.value)} placeholder="message" aria-label="Message" />
            <button type="submit" disabled={send.busy || !text}>Send</button>
          </form>
          <div className="meta">{limits && (limits.maxPayload ? `max ${formatBytes(limits.maxPayload)}` : 'no size limit')}</div>
          <Status a={send} />
          {qr && <img className="qr" src={qr} alt="QR code of the room link" />}
          <div className="row">
            <button onClick={() => copy.run(async () => { await navigator.clipboard.writeText(link); return 'copied'; })}>Copy link</button>
          </div>
          <Status a={copy} />
        </>
      )}
    </section>
  );
}
