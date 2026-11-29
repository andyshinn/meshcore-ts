import { SerialPort } from 'serialport';
import { MeshCoreSession, Transports } from '@andyshinn/meshcore-ts';
import { requireArg } from './lib/helpers';

const path = requireArg(
  process.argv,
  2,
  'usage: pnpm example examples/echo-bot.ts <serial-port>',
);

const port = new SerialPort({ path, baudRate: 115200 });
const session = new MeshCoreSession({ transport: new Transports.Serial(port) });

const handled = new Set<string>();

session.events.on('transportState', async (state) => {
  if (state !== 'connected') return;
  console.log('Connected');
  // The handshake syncs the clock too, but only after the contact and channel
  // sync. The advert below goes out now, so set the clock first or it carries
  // a stale timestamp.
  await session.syncDeviceTime();
  await session.sendSelfAdvert(true);
});

session.events.on('messages', async (key, messages) => {
  const last = messages.at(-1);
  // Only inbound messages (owner sends omit fromPublicKeyHex), once each.
  if (!last || !last.fromPublicKeyHex || handled.has(last.id)) return;
  handled.add(last.id);

  console.log(`Echoing to ${key}: ${last.body}`);
  await session.sendDmText(key, last.body, `echo-${last.id}`);
});

session.start();
console.log('Echo bot running. Ctrl-C to stop.');
