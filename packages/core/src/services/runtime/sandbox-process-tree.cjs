const fs = require('node:fs'),
  path = require('node:path');
function stat(pid) {
  try {
    const text = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'),
      fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
    return {
      pid,
      ppid: Number(fields[1]),
      start: fields[19],
      state: fields[0],
    };
  } catch {
    return null;
  }
}
function same(p) {
  const now = stat(p.pid);
  return now && now.start === p.start && !['Z', 'X'].includes(now.state);
}
function monitorIdentity(dir) {
  try {
    const pid = Number(fs.readFileSync(path.join(dir, 'monitor.pid'), 'utf8'));
    if (!Number.isSafeInteger(pid) || pid <= 1) return null;
    const identity = stat(pid);
    const args = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
    return identity && args[1] === path.join(__dirname, 'sandbox-monitor.cjs') &&
      args[2] === dir ? identity : null;
  } catch {
    return null;
  }
}
function collectOwned(dir, freeze) {
  const invocation = path.basename(dir);
  if (!/^[a-f0-9-]{36}$/.test(invocation)) throw Error('invalid invocation');
  if (process.platform !== 'linux') return [];
  const root = monitorIdentity(dir)?.pid ?? 0;
  const owned = new Map(),
    frozen = new Set(),
    marker = Buffer.from('\0BUG_RCA_INVOCATION_ID=' + invocation + '\0');
  try {
    const previous = JSON.parse(
      fs.readFileSync(path.join(dir, 'owned-processes.json'), 'utf8'),
    );
    if (Array.isArray(previous))
      for (const p of previous)
        if (Number.isSafeInteger(p.pid) && p.pid > 1 && /^\d+$/.test(p.start))
          owned.set(p.pid, p);
  } catch {}
  for (let pass = 0; pass < 8; pass++) {
    const all = fs
        .readdirSync('/proc')
        .filter((n) => /^\d+$/.test(n))
        .map((n) => stat(Number(n)))
        .filter(Boolean),
      ids = new Set(root ? [root] : []);
    for (const p of owned.values()) if (same(p)) ids.add(p.pid);
    for (const p of all)
      try {
        if (
          Buffer.concat([
            Buffer.from([0]),
            fs.readFileSync('/proc/' + p.pid + '/environ'),
          ]).includes(marker)
        )
          ids.add(p.pid);
      } catch {}
    let added = true;
    while (added) {
      added = false;
      for (const p of all)
        if (ids.has(p.ppid) && !ids.has(p.pid)) {
          ids.add(p.pid);
          added = true;
        }
    }
    let count = 0;
    for (const p of all)
      if (
        ids.has(p.pid) &&
        p.pid > 1 &&
        p.pid !== root &&
        p.pid !== process.pid &&
        same(p) &&
        (freeze
          ? !frozen.has(p.pid + ':' + p.start)
          : owned.get(p.pid)?.start !== p.start)
      ) {
        if (owned.size >= 2048) throw Error('invocation process limit');
        try {
          if (freeze) {
            process.kill(p.pid, 'SIGSTOP');
            frozen.add(p.pid + ':' + p.start);
          }
          owned.set(p.pid, p);
          count++;
        } catch (e) {
          if (e.code !== 'ESRCH') throw e;
        }
      }
    if (!count) {
      const result = [...owned.values()];
      saveOwned(dir, result);
      return result;
    }
  }
  throw Error('invocation tree did not quiesce');
}
function captureOwned(dir) {
  return collectOwned(dir, false);
}
function freezeOwned(dir) {
  return collectOwned(dir, true);
}
function reapOwned(owned) {
  for (const p of [...owned].reverse())
    if (same(p))
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch (e) {
        if (e.code !== 'ESRCH') throw e;
      }
  const deadline = Date.now() + 1000;
  while (owned.some(same)) {
    if (Date.now() >= deadline) throw Error('invocation children still alive');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}
function saveOwned(dir, owned) {
  const file = path.join(dir, 'owned-processes.json');
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(owned), { mode: 0o600 });
  fs.renameSync(temp, file);
}
function recordOwned(dir, pid) {
  if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  const identity = stat(pid);
  if (!identity) return;
  const file = path.join(dir, 'owned-processes.json');
  const owned = fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, 'utf8'))
    : [];
  saveOwned(dir, [...owned.filter((item) => item.pid !== pid), identity]);
}
module.exports = { captureOwned, freezeOwned, reapOwned, recordOwned, monitorIdentity };
