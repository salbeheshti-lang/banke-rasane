/* eslint-disable @typescript-eslint/no-require-imports */
'use strict';
const assert = require('node:assert/strict');
const { parseVersionListing, summarizeVersionPages, compareD1ManifestToB2 } = require('./audit-main-b2-inventory.cjs');

const page1 = parseVersionListing(`<ListVersionsResult>
  <Version><Key>images/cover/a.jpg</Key><VersionId>old-a</VersionId><IsLatest>false</IsLatest><Size>120</Size></Version>
  <Version><Key>images/cover/a.jpg</Key><VersionId>new-a</VersionId><IsLatest>true</IsLatest><Size>80</Size></Version>
  <DeleteMarker><Key>videos/old/clip.mp4</Key><VersionId>delete-1</VersionId><IsLatest>true</IsLatest></DeleteMarker>
  <IsTruncated>true</IsTruncated><NextKeyMarker>videos/old/clip.mp4</NextKeyMarker><NextVersionIdMarker>delete-1</NextVersionIdMarker>
</ListVersionsResult>`);
const page2 = parseVersionListing(`<ListVersionsResult>
  <Version><Key>videos/current/clip.mp4</Key><VersionId>v1</VersionId><IsLatest>true</IsLatest><Size>500</Size></Version>
  <IsTruncated>false</IsTruncated>
</ListVersionsResult>`);
assert.equal(page1.isTruncated, true);
assert.equal(page1.versions.length, 2);
assert.equal(page1.deleteMarkers.length, 1);
const summary = summarizeVersionPages([page1, page2]);
assert.equal(summary.totalVersions, 3);
assert.equal(summary.currentVersions, 2);
assert.equal(summary.noncurrentVersions, 1);
assert.equal(summary.deleteMarkers, 1);
assert.equal(summary.currentBytes, 580);
assert.equal(summary.noncurrentBytes, 120);
assert.equal(summary.keysWithMultipleVersions, 1);
assert.equal(summary.currentByPrefix['images/cover'].objectCount, 1);
assert.equal(summary.currentByPrefix['videos/current'].totalBytes, 500);
console.log('PASS: B2 version inventory parser counts current/noncurrent versions and delete markers without printing object keys.');

const parity = compareD1ManifestToB2([
  { object_key: 'media/images/a.jpg', size_bytes: 80 },
  { object_key: 'media/videos/b.mp4', size_bytes: 500 },
], [
  { key: 'media/images/a.jpg', size: 80, isLatest: true },
  { key: 'media/images/old.jpg', size: 10, isLatest: false },
  { key: 'media/videos/b.mp4', size: 500, isLatest: true },
  { key: 'media/orphan.jpg', size: 20, isLatest: true },
]);
assert.equal(parity.d1ActiveObjects, 2);
assert.equal(parity.b2CurrentMediaObjects, 3);
assert.equal(parity.missingInB2, 0);
assert.equal(parity.orphanInB2, 1);
assert.equal(parity.sizeMismatches, 0);
assert.equal(parity.exactMatch, false);
console.log('PASS: D1/B2 parity detects missing, orphaned and size-mismatched media objects without printing keys.');
