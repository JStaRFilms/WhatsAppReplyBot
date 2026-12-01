import { closeSync, fstatSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';

const blocked = () => new Error('Another launcher is open or its lock remains after a crash. Ownership could not be verified. Nothing was started or removed.');
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

// A kernel-owned guard serializes checking, unlinking and recreating the lock.
// A second stale-lock reader must never unlink a new launcher's file. The guard
// itself needs no crash recovery on Linux or Windows.
export async function acquireLauncherLock(path, metadata, { probe = pid => process.kill(pid, 0), verifyVacant } = {}) {
  const name = 'otherme-launcher-'+metadata.rootId;
  const address = process.platform === 'linux' ? '\0'+name : process.platform === 'win32' ? '\\\\.\\pipe\\'+name : undefined;
  const guard = address && createServer(socket => socket.destroy());
  if (guard) {
    await new Promise((resolve, reject) => {
      guard.once('error', () => reject(blocked()));
      guard.listen(address, resolve);
    });
  }
  try {
    let fd;
    try { fd = openSync(path, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!guard) throw blocked();
      const stale = lstatSync(path, { bigint: true });
      if (!stale.isFile()) throw blocked();
      const contents = readFileSync(path, 'utf8');
      if (contents === '') {
        if (!metadata.headless) throw blocked();
      } else {
        let owner;
        try { owner = JSON.parse(contents); } catch { throw blocked(); }
        if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || owner.rootId !== metadata.rootId) throw blocked();
        let dead = false;
        try { probe(owner.pid); } catch (reason) { dead = reason.code === 'ESRCH'; }
        if (!dead) throw blocked();
      }
      if (!verifyVacant || !await verifyVacant()) throw blocked();
      if (!sameFile(stale, lstatSync(path, { bigint: true }))) throw blocked();
      unlinkSync(path);
      try { fd = openSync(path, 'wx', 0o600); }
      catch (reason) { if (reason.code === 'EEXIST') throw blocked(); throw reason; }
    }
    const owned = fstatSync(fd, { bigint: true });
    const release = ({ remove = true } = {}) => {
      closeSync(fd);
      if (!remove) return;
      try { if (sameFile(owned, lstatSync(path, { bigint: true }))) unlinkSync(path); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    };
    try { writeFileSync(fd, JSON.stringify(metadata)); }
    catch (error) { release(); throw error; }
    return release;
  } finally {
    if (guard) await new Promise(resolve => guard.close(resolve));
  }
}
