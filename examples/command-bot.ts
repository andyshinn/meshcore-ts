import { SerialPort } from 'serialport';
import { MeshCoreSession, Transports } from '@andyshinn/meshcore-ts';
import { requireArg } from './lib/helpers';

const path = requireArg(
  process.argv,
  2,
  'usage: pnpm example examples/command-bot.ts <serial-port>',
);

const port = new SerialPort({ path, baudRate: 115200 });
const session = new MeshCoreSession({ transport: new Transports.Serial(port) });

const handled = new Set<string>();

const helpMenu = [
  '🤖 Command Bot Help',
  '/help - show this menu',
  '/ping - replies with pong',
  '/date - replies with current date',
].join('\n');

function reply(text: string): string {
  switch (text.trim()) {
    case '/ping':
      return 'PONG! 🏓';
    case '/date':
      return new Date().toISOString();
    default:
      return helpMenu;
  }
}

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
  if (!last || !last.fromPublicKeyHex || handled.has(last.id)) return;
  handled.add(last.id);

  console.log(`Command from ${key}: ${last.body}`);
  await session.sendDmText(key, reply(last.body), `cmd-${last.id}`);
});

session.start();
console.log('Command bot running. Ctrl-C to stop.');
