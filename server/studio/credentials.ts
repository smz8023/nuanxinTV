import type { ChildProcess } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Workspace processes can only ask the parent to open credentials belonging to
// their own account. The master key never enters a member directory or IPC.
export async function credentialBridge(root: string) {
  const file = join(root, 'credentials.key');
  try {
    await writeFile(file, randomBytes(32), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const key = await readFile(file);
  if (key.length !== 32) throw new Error('Invalid studio credential key');
  return (child: ChildProcess, accountId: string) => {
    const context = Buffer.from('studio-v1/' + accountId);
    child.on('message', message => {
      if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'opentv:secret') return;
      const { id, operation, data } = message as Record<string, unknown>;
      if (typeof id !== 'string' || typeof data !== 'string') return;
      let result: string | undefined;
      try {
        if (operation === 'seal') {
          const nonce = randomBytes(12);
          const cipher = createCipheriv('aes-256-gcm', key, nonce);
          cipher.setAAD(context);
          const body = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
          result = Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64');
        } else if (operation === 'open') {
          const input = Buffer.from(data, 'base64');
          const decipher = createDecipheriv('aes-256-gcm', key, input.subarray(0,12));
          decipher.setAAD(context);
          decipher.setAuthTag(input.subarray(12,28));
          result = Buffer.concat([decipher.update(input.subarray(28)), decipher.final()]).toString('utf8');
        }
      } catch {
        // Report the same failure for corrupt records and other workspaces.
        result = undefined;
      }
      if (child.connected) child.send({ type: 'opentv:secret-result', id, result }, error => {
        if (error && child.connected) child.disconnect();
      });
    });
  };
}
