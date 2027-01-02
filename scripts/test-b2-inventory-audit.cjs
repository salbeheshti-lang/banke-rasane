'use strict';
const assert = require('node:assert/strict');
const { parseVersionListing, summarizeVersionPages } = require('./audit-main-b2-inventory.cjs');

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
