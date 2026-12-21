// No public listener. The parent sends requests to a private per-workspace socket.
import { Agent, buildConnector, setGlobalDispatcher } from 'undici';
import { join } from 'node:path';
import { resolvePublicUrl } from '../remake/url-ingest.ts';
import { createServer } from '../index.ts';

const [socket, home, id] = process.argv.slice(2);
if (!process.send || !socket || !home || !id) throw new Error('Missing workspace context');
process.umask(0o077);
// Validate and pin the destination of every connection, including redirected requests.
const dial = buildConnector({});
setGlobalDispatcher(new Agent({
  connect(options, callback) {
    const { hostname, protocol, port } = options;
    const host = hostname.includes(':') ? '[' + hostname + ']' : hostname;
    if (protocol !== 'https:') return callback(new Error('Use a public HTTPS endpoint'), null);
    void resolvePublicUrl(protocol + '//' + host + (port ? ':' + port : '')).then(
      ({ address }) => dial({ ...options, hostname: address, servername: hostname }, callback),
      () => callback(new Error('A public model endpoint is required'), null),
    );
  },
}));

const service = await createServer({
  studioMember: true,
  projectsDir: join(home, 'projects'), configPath: join(home, '.opentv', 'config.json'),
  // This worker owns one private project root. Never reuse it for another account.
  canAccessProject: () => true,
  getUserDataScope: () => ({ accountId: id, workspaceId: id }),
  writeRuntimeState: false,
});
process.once('disconnect', () => {
  void service.close().then(() => process.exit(0), () => process.exit(1));
});
service.server.listen(socket, () => process.send?.('ready'));
