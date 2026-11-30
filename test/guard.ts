// Test preload: any attempt to run osascript (a real send, or a Contacts query) fails the test run.
const realSpawn = Bun.spawn;
const realSpawnSync = Bun.spawnSync;
const bad = (cmd: unknown) => {
  const argv = Array.isArray(cmd) ? cmd : (cmd as { cmd?: string[] })?.cmd;
  return Array.isArray(argv) && /(^|\/)osascript$/.test(String(argv[0]));
};
(Bun as any).spawn = (cmd: any, opts?: any) => {
  if (bad(cmd)) throw new Error("TEST GUARD: osascript must never run in tests");
  return realSpawn(cmd, opts);
};
(Bun as any).spawnSync = (cmd: any, opts?: any) => {
  if (bad(cmd)) throw new Error("TEST GUARD: osascript must never run in tests");
  return realSpawnSync(cmd, opts);
};
