# QA Backblaze B2 bucket audit

The QA Worker exposes a manager-only, read-only inventory endpoint:

`GET /api/central/v1/media/bucket-audit`

## Access

Send the existing BankResaneh session token in the Authorization header:

```http
Authorization: Bearer <session-token>
```

The endpoint requires the authenticated account role to be `manager`. It uses the Worker-configured Backblaze B2 S3 credentials and calls only S3 `ListObjectsV2` GET requests. It does not upload, overwrite, delete, or mutate objects.

## Response

- `bucket`: configured bucket name.
- `objectCount`: number of actual objects returned by B2.
- `totalBytes`: sum of actual object sizes.
- `pagesScanned`: number of ListObjectsV2 pages read.
- `complete`: `true` only when B2 reports the final page; if false, the count is partial and must not be treated as the bucket total.
- `byPrefix`: object counts and byte totals grouped by the first two key segments, such as `media/images`.

The endpoint intentionally does not return object keys or credentials. The D1 comparison is performed separately against `media_objects`; the current QA reference count is 478.

## Limits and troubleshooting

The scan reads at most 1,000 pages of up to 1,000 objects each. If the result is incomplete, do not infer that the remainder is empty. A B2 authorization error usually means the application key lacks the required file-listing capability; grant only the minimum required list permission to the QA key. Never paste the session token or B2 credentials into an issue or chat.

## Browser-console check

```js
(async () => {
  const token = localStorage.getItem('bankresaneh_token');
  const response = await fetch('/api/central/v1/media/bucket-audit', {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  console.log('HTTP:', response.status);
  console.log(JSON.stringify(await response.json(), null, 2));
})();
```
