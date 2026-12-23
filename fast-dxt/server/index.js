#!/usr/bin/env node
// FastLink helper — one per Claude Code session (MCP over stdio), forwarding to the relay.
//
//   node index.js                                  MCP stdio server (what Claude Code runs)
//   node index.js pair <CODE> [--name <machine>] [--relay <url>]
//                                                  pair this machine once (code: https://relay.ytx.app/pair/new)
//   node index.js unpair                           revoke this machine on the relay and forget it
//   node index.js machines                         list this account's paired machines
//   node index.js revoke <id|name>                 revoke another machine (e.g. a lost laptop)
//   node index.js lock <browser> [--replace] [--quiet]
//                                                  make the lock code for a secure browser (fast-ext/secure-only/);
//                                                  --quiet saves it without printing it (remote/automated setup)
//   node index.js unlock <browser>                 forget this machine's lock code for it
//   node index.js secret set <name> --origin https://site [--origin …] [--kind password|username|otp]
//                                                  store a secret for fast_fill {secretRef:"<name>"}; the value is
//                                                  read from stdin (a pipe, or a hidden prompt), never an argument
//   node index.js secret list                      names, kinds and sites (never values)
//   node index.js secret rm <name>                 forget a secret
//   node index.js secret trust <browser>           accept a browser's new secret key (its FastLink was reinstalled)
import { createInterface } from 'node:readline';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadAgent, pair, removeAgent, agentFilePath, listMachines, revokeMachine, lastBrowserStore, DEFAULT_RELAY, PAIR_URL } from './agentFile.js';
import { createHelper, HELPER_VERSION } from './helper.js';
import { log } from './log.js';

const SELF = fileURLToPath(import.meta.url);
const PAIR_COMMAND = `node ${SELF} pair`;

function flag(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function runPair(argv) {
  const code = argv.find((a, i) => i > 0 && !a.startsWith('--') && !argv[i - 1].startsWith('--'));
  if (!code) {
    console.error(`usage: ${PAIR_COMMAND} <CODE> [--name <machine>] [--relay <url>]\nGet a code at ${PAIR_URL}`);
    process.exit(2);
  }
  const name = flag(argv, '--name') || hostname();
  const relay = flag(argv, '--relay') || DEFAULT_RELAY;
  try {
    const { file } = await pair({ code: code.trim(), name, relay });
    console.log(`Paired "${name}" with ${relay}. Saved to ${file}.\nReconnect FastLink in Claude Code (/mcp) to use it.`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

function requireAgent() {
  const agent = loadAgent();
  if (!agent) { console.error(`Not paired (${agentFilePath()} doesn't exist). Pair first: ${PAIR_COMMAND} <CODE>`); process.exit(1); }
  return agent;
}

const when = (ms) => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : 'never');

async function runMachines() {
  const list = await listMachines(requireAgent());
  for (const m of list) console.log(`${m.id}  ${String(m.name || '(no name)').padEnd(24)} paired ${when(m.createdAt)}  last used ${when(m.lastSeen)}${m.self ? '  (this machine)' : ''}`);
  if (!list.length) console.log('No machines.');
}

async function runRevoke(which) {
  if (!which) { console.error(`usage: ${PAIR_COMMAND.replace(/ pair$/, '')} revoke <id|name>  (ids from: machines)`); process.exit(2); }
  const agent = requireAgent();
  const list = await listMachines(agent);
  const hits = list.filter((m) => m.id === which || m.name === which);
  if (hits.length !== 1) {
    console.error(hits.length ? `"${which}" matches ${hits.length} machines; use its id:` : `No machine "${which}". Machines:`);
    for (const m of (hits.length ? hits : list)) console.error(`  ${m.id}  ${m.name || '(no name)'}`);
    process.exit(1);
  }
  if (hits[0].self) { console.error('That is this machine. Use: unpair'); process.exit(1); }
  await revokeMachine(agent, hits[0].id);
  console.log(`Revoked "${hits[0].name || hits[0].id}" (${hits[0].id}). Its token no longer works.`);
}

async function runUnpair() {
  const agent = loadAgent();
  if (!agent) return console.log(`Not paired (${agentFilePath()} doesn't exist).`);
  let note = 'Revoked on the relay.';
  try { await revokeMachine(agent, 'self'); }
  catch (e) { note = `Could NOT revoke it on the relay (${e.message}); revoke it from another machine with: revoke ${agent.name || '<id>'}`; }
  removeAgent();
  console.log(`Unpaired. ${note} Removed ${agentFilePath()}.`);
}

function serve() {
  const helper = createHelper({ loadAgent, pairCommand: PAIR_COMMAND, lastBrowserStore });
  const write = (msg) => { if (msg) process.stdout.write(JSON.stringify(msg) + '\n'); };
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
    // Requests run concurrently: parallel tool calls on different tabs mustn't wait on each other.
    for (const m of Array.isArray(msg) ? msg : [msg]) {
      helper.handle(m).then(write, (e) => log(`handler crashed: ${e.stack || e}`));
    }
  });
  // A stdio server lives exactly as long as its parent: when the pipe closes (clean exit,
  // crash, SIGKILL) stdin ends and we exit. hvm 2026-09-16 had 350 orphans before this.
  // Covered by test/stdio-orphan.test.mjs.
  // Every graceful exit first ends this session on the relay, so the browser closes the tabs it
  // opened (fb#45); capped, so a dead relay never holds the exit. SIGKILL can't: the browser's
  // 30-minute idle close covers that.
  let leaving = false;
  const leave = (why) => {
    if (leaving) return;
    leaving = true;
    log(`exiting: ${why}`);
    const cap = new Promise((r) => setTimeout(r, END_SESSION_CAP_MS).unref());
    Promise.race([helper.endSession().then((ended) => { if (ended) log('ended the relay session (its tabs close)'); }, (e) => log(`session end not sent: ${e.message}`)), cap])
      .finally(() => process.exit(0));
  };
  process.stdin.once('end', () => leave('stdin ended (the MCP client closed the pipe)'));
  process.stdin.once('close', () => leave('stdin closed (the MCP client closed the pipe)'));
  watchForDeath(leave);
  log(`helper ${HELPER_VERSION} up (node ${process.version}, parent pid ${process.ppid}, ${loadAgent() ? 'paired' : `unpaired: ${agentFilePath()} missing`})`);
}

// Every way this process can end leaves a line in ~/.fastlink/helper.log (log.js), because
// stderr is often already gone by then (Alex b1 11-11: a helper vanished overnight, nothing
// in the MCP log). A bug in one request is logged and the helper keeps serving: it holds no
// state a failed request can corrupt, and a dead stdio server cannot be restarted from the
// inside (the pipe belongs to the MCP client; it takes a /mcp reconnect). SIGKILL (the OS
// out-of-memory killer, kill -9) cannot be caught: the hourly heartbeat's last line, with
// its memory figure, is what dates and explains that case.
const HEARTBEAT_MS = 60 * 60 * 1000;
const END_SESSION_CAP_MS = 2000;
function watchForDeath(leave) {
  const mb = () => `${Math.round(process.memoryUsage().rss / 1048576)} MB`;
  process.stdout.on('error', (e) => leave(`stdout failed (${e.code || e.message}): the MCP client is gone`));
  process.stderr.on('error', () => { /* stderr gone: log.js still writes the file */ });
  process.on('uncaughtException', (e) => log(`uncaught exception (kept running): ${e?.stack || e}`));
  process.on('unhandledRejection', (e) => log(`unhandled rejection (kept running): ${e?.stack || e}`));
  for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT']) {
    process.once(sig, () => leave(`got ${sig} (parent pid now ${process.ppid}, rss ${mb()})`));
  }
  process.on('exit', (code) => log(`exit code ${code} after ${Math.round(process.uptime())}s`));
  setInterval(() => log(`alive: up ${Math.round(process.uptime() / 60)} min, rss ${mb()}, parent pid ${process.ppid}`), HEARTBEAT_MS).unref();
}

async function runLock(browser, replace, quiet) {
  const { createLock } = await import('./lockFile.js');
  const { file, code } = await createLock(browser, { replace });
  if (quiet) { console.log(`Lock code for "${browser}" saved in ${file} (not printed). Paste that file's content into the browser's FastLink options.`); return; }
  console.log(`Lock code for "${browser}" (saved in ${file}; it never goes to the relay):\n\n  ${code}\n`);
  console.log(`Paste it into that browser's FastLink options -> "Secure browser lock", with its allowed sites.`);
  console.log('Scripts on this machine then seal every call to that browser automatically.');
}

async function runUnlock(browser) {
  const { removeLock } = await import('./lockFile.js');
  const { file, had } = removeLock(browser);
  console.log(had ? `Removed ${file}. This machine can no longer drive "${browser}".` : `No lock code for "${browser}" on this machine.`);
}

// The secret's value: all of a piped stdin, or one line typed at a prompt that shows nothing.
async function readSecretValue() {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) {
    const parts = [];
    for await (const c of stdin) parts.push(c);
    return Buffer.concat(parts).toString('utf8').replace(/\r?\n$/, '');
  }
  stderr.write('Secret (not shown): ');
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  try {
    let v = '';
    for await (const chunk of stdin) {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return v;
        if (ch === '\u0003' || ch === '\u0004') throw new Error('cancelled; nothing stored');
        v = ch === '\u007f' || ch === '\b' ? v.slice(0, -1) : v + ch;
      }
    }
    return v;
  } finally { stdin.setRawMode(false); stderr.write('\n'); }
}

async function runSecret([sub, name, ...rest]) {
  const S = await import('./secrets.js');
  if (sub === 'set') {
    const opt = { origins: [] };
    for (let i = 0; i < rest.length; i += 2) {
      if (rest[i] === '--origin' && rest[i + 1]) opt.origins.push(S.parseOrigin(rest[i + 1]));
      else if (rest[i] === '--kind' && rest[i + 1]) opt.kind = rest[i + 1];
      else throw new Error('usage: secret set <name> --origin https://site [--origin …] [--kind password|username|otp]  (the value comes from stdin, never an argument)');
    }
    const r = await S.setSecret(name, await readSecretValue(), opt);
    console.log(`${r.replaced ? 'Replaced' : 'Stored'} ${r.kind} "${r.name}" for ${r.origins.join(', ')}. Use it as fast_fill {match, secretRef:"${r.name}"}.`);
  } else if (sub === 'list') {
    const list = S.listSecrets();
    for (const s of list) console.log(`${s.name.padEnd(28)} ${s.kind.padEnd(9)} ${s.origins.join(', ')}`);
    if (!list.length) console.log('No secrets.');
  } else if (sub === 'rm' && name) {
    if (!S.removeSecret(name)) throw new Error(`no secret named "${name}"`);
    console.log(`Removed "${name}".`);
  } else if (sub === 'trust' && name) {
    console.log(S.forgetBrowserKey(name) ? `Forgot the old key of "${name}"; its next secret fill remembers the new one.` : `No key remembered for "${name}".`);
  } else throw new Error('usage: secret set <name> --origin https://site | secret list | secret rm <name> | secret trust <browser>');
  process.exit(0);
}

const cmd = process.argv[2];
if (cmd === 'pair') await runPair(process.argv.slice(2));
else if (cmd === 'unpair') await runUnpair();
else if (cmd === 'machines') await runMachines().catch((e) => { console.error(e.message); process.exit(1); });
else if (cmd === 'revoke') await runRevoke(process.argv[3]).catch((e) => { console.error(e.message); process.exit(1); });
else if (cmd === 'lock') await runLock(process.argv[3], process.argv.includes('--replace'), process.argv.includes('--quiet')).catch((e) => { console.error(e.message); process.exit(1); });
else if (cmd === 'unlock') await runUnlock(process.argv[3]).catch((e) => { console.error(e.message); process.exit(1); });
else if (cmd === 'secret') await runSecret(process.argv.slice(3)).catch((e) => { console.error(e.message); process.exit(1); });
else if (cmd === undefined) serve();
else { console.error(`unknown command "${cmd}". Commands: pair <CODE> [--name <machine>] [--relay <url>], unpair, machines, revoke <id|name>, lock <browser> [--replace] [--quiet], unlock <browser>, secret set|list|rm|trust`); process.exit(2); }
