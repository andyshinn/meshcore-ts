import { SerialPort } from 'serialport';
import { MeshCoreSession, Transports } from '@andyshinn/meshcore-ts';
import { syncClockAndAdvert } from './lib/advert';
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
  // Set the clock before advertising; a radio that is ahead keeps its clock.
  await syncClockAndAdvert(session);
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
