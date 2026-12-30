// Manual check: replay what /join.cmd does (write package.json, pull boot.js, run it) against a live hub.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from '../server.js';

const run = promisify(execFile);
const server = createServer({ token: 'sekret', publicUrl: 'https://hub.tail1.ts.net' });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const origin = 'http://127.0.0.1:' + port;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srm-join-'));
fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
const boot = await (await fetch(origin + '/boot.js')).text();
fs.writeFileSync(path.join(dir, 'boot.mjs'), boot);
const ws = 'ws://127.0.0.1:' + port + '/ws?token=sekret';
const out = await run(process.execPath, [path.join(dir, 'boot.mjs'), '--server', ws, '--name', 'OFFICE-PC', '--dir', dir, '--no-run']);
console.log(out.stdout.trim());
console.log('agent files:', fs.readdirSync(path.join(dir, 'agent')).join(', '));
// start the real agent from the unpacked dir; it should connect and print a pairing code
const child = execFile(process.execPath, [path.join(dir, 'agent', 'agent.js'), '--server', ws, '--name', 'OFFICE-PC'], { cwd: dir });
let logText = '';
child.stdout.on('data', (d) => { logText += d; });
child.stderr.on('data', (d) => { logText += d; });
await new Promise((r) => setTimeout(r, 2500));
child.kill();
console.log('agent said:', logText.split('\n').filter(Boolean).slice(0, 4).join(' | '));
const html = await (await fetch(origin + '/join?token=sekret&name=OFFICE-PC')).text();
console.log('join page link:', html.includes('join.cmd?token=sekret&amp;name=OFFICE-PC'));
server.closeAllConnections();
server.close();
