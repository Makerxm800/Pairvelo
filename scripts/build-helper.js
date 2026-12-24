'use strict';
// Builds the Rust input helper and places it in helper/dist/<platform>-<arch>/
// where electron-builder picks it up as an extraResource and the app finds it
// at runtime. Usage: node scripts/build-helper.js [target-triple] [platform-arch]
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const target = process.argv[2] || '';
const platformArch = process.argv[3] || `${process.platform}-${process.arch}`;
const exe = process.platform === 'win32' || platformArch.startsWith('win32')
  ? 'pairvelo-input.exe' : 'pairvelo-input';

const args = ['build', '--release', '--manifest-path', path.join(root, 'helper', 'Cargo.toml')];
if (target) args.push('--target', target);
execFileSync(process.env.CARGO || 'cargo', args, { stdio: 'inherit' });

const built = target
  ? path.join(root, 'helper', 'target', target, 'release', exe)
  : path.join(root, 'helper', 'target', 'release', exe);
const destDir = path.join(root, 'helper', 'dist', platformArch);
fs.mkdirSync(destDir, { recursive: true });
fs.copyFileSync(built, path.join(destDir, exe));
console.log(`helper -> ${path.join(destDir, exe)}`);
