# Desktop provider model discovery

`POST /api/providers/models/discover` accepts JSON `{ baseUrl, key?, id? }`.
It lists models without saving a profile or credentials. The Add and Edit
provider dialogs use the same endpoint validation and protocol selection as
saving. Remote URLs require HTTPS. HTTP is allowed on loopback. URLs cannot
contain credentials, a query or a fragment. Provider requests refuse redirects.

Omit `key` for anonymous discovery. When `id` identifies a provider with a
saved key, omitting `key` requests that credential and requires an exact match
between the submitted URL and the saved URL. A supplied key overrides storage.
An explicit empty string requests anonymous discovery even when editing.

- HTTP 200 success returns `{ ok: true, models, names, durationMs }`. The list
  contains up to 1,000 distinct IDs. The names object maps IDs to available
  display names. IDs and names containing the credential are excluded.
- HTTP 200 failure returns `{ ok: false, error, durationMs, code?, httpStatus? }`.
  Errors are redacted. Provider HTTP 401 and 403 map to `unauthorized`, other
  HTTP failures to `http_error`, and timeouts to `timeout`. The deadline is
  45 seconds. Disconnecting cancels the listing.
- Invalid input or a saved-key URL mismatch returns HTTP 400. An unknown
  saved provider returns HTTP 404.

`POST /api/providers/:id/test` shares the listing logic for saved profiles.
`POST /api/providers/:id/models/refresh` saves the refreshed list.
