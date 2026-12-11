// Prints the admin address from RELAY_ADMIN_KEY in the env file (argv[2]), generating and saving a key first if missing.
import { appendFileSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import { generatePrivateKey, privateKeySigner } from '../client/src';

const file = process.argv[2] ?? '.env.live';
const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
let key = text.match(/^RELAY_ADMIN_KEY=(\S+)/m)?.[1];
if (!key) {
  key = generatePrivateKey();
  appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}RELAY_ADMIN_KEY=${key}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  console.error(`generated admin key in ${file}`);
}
console.log(privateKeySigner(key).address);
