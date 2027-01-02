/* eslint-disable @typescript-eslint/no-require-imports */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'src/app/page.tsx'), 'utf8');

assert.doesNotMatch(page, /window\.location\.reload\(\)/, 'profile saves must not reload the whole application');
assert.equal((page.match(/onProfileUpdated\(savedProfile\)/g) || []).length, 2,
  'both profile editors must publish the saved user to application state');
assert.match(page, /function UserProfileModal\([\s\S]{0,300}onProfileUpdated: \(user: User\) => void/);
assert.match(page, /function ProfileTab\([\s\S]{0,250}onProfileUpdated: \(user: User\) => void/);
assert.match(page, /<ProfileTab currentUser=\{currentUser\} showToast=\{showToast\} onProfileUpdated=\{onProfileUpdated\} \/>/);
assert.match(page, /<UserProfileModal[\s\S]{0,250}onProfileUpdated=\{setCurrentUser\}/);
assert.match(page, /onProfileUpdated=\{setCurrentUser\}/);
process.stdout.write('PASS: profile updates update React application state without a full-page reload.\n');
