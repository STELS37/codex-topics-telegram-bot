#!/usr/bin/env node
'use strict';

const fs = require('fs');
const { spawn } = require('child_process');

const marker = process.env.SERVER_GUARD_TEST_MARKER;
if (!marker) process.exit(64);

process.on('SIGTERM', () => {});
const descendant = spawn(process.execPath, [
  '-e',
  "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"
], {
  stdio: 'ignore',
  detached: false
});
fs.writeFileSync(marker, String(descendant.pid), { mode: 0o600 });
setInterval(() => {}, 1000);
