import { useState } from 'react';
import type { Settings } from './session';
import { Field, Status, useAction } from './ui';

type Props = {
  settings: Settings;
  onSettings: (s: Settings) => void;
  address?: string;
  connection: 'connected' | 'connecting' | 'disconnected';
  notice?: string;
  onReconnect: () => void;
  /** Saves the key (throws `invalid key`) and reconnects. */
  onReplaceKey: (hex: string) => void;
};

export function ConnectionPane({ settings, onSettings, address, connection, notice, onReconnect, onReplaceKey }: Props) {
  const [newKey, setNewKey] = useState('');
  const replace = useAction();
  const copy = useAction();
  const set = (k: keyof Settings) => (v: string) => onSettings({ ...settings, [k]: v });

  return (
    <section className="pane">
      <h2>Connection</h2>
      <Field label="SpacetimeDB" value={settings.server} onChange={set('server')} />
      <Field label="Database" value={settings.db} onChange={set('db')} />
      <div className="row"><button onClick={onReconnect}>Reconnect</button></div>
      {notice && <div className="error">{notice}</div>}

      <h3>Identity</h3>
      <dl className="claims">
        <dt>address</dt>
        <dd>
          {address ? <code>{address}</code> : <em>not connected</em>}
          {address && <> <button disabled={copy.busy} onClick={() => copy.run(async () => {
            await navigator.clipboard.writeText(address);
            return 'copied';
          })}>Copy</button></>}
        </dd>
        <dt>connection</dt><dd className={connection}>{connection}</dd>
      </dl>
      <Status a={copy} />
      <p className="muted">Paste the address into a topic's read/write key list to grant it access.</p>

      <Field label="Replace key (0x + 64 hex)" value={newKey} onChange={setNewKey} placeholder="0x…" />
      <button disabled={replace.busy || !newKey.trim()} onClick={() => replace.run(async () => {
        if (!confirm('Replace your key? Read/write grants to your current address stop working for the new one.')) return;
        onReplaceKey(newKey.trim());
        setNewKey('');
        return 'key replaced';
      })}>Replace key</button>
      <Status a={replace} />
    </section>
  );
}
