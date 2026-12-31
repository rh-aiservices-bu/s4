# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.6.0] - 2026-12-31

### Security

- Helm: with `s3.existingSecret` set and `auth.enabled=true` (the default), a Secret without `UI_USERNAME` and
  `UI_PASSWORD`, as in the README's earlier example, left the web UI and its API open without login. Upgrading closes
  it: the web UI then refuses every request, a login attempt with `503 LoginNotConfigured`, until both keys are in the
  Secret (restart the pod after adding them). To run without a login, set `auth.enabled=false`. The manifests
  in `kubernetes/` demand a login in the same way. The S3 API is not affected.
  **Before upgrading, if S4 sits behind an OAuth proxy** or another login of its own, with `auth.enabled` left at
  `true` and an existing Secret without the two keys: set `auth.enabled=false`, or the web UI refuses every request.
  With the raw manifests, remove `DISABLE_AUTH` from the ConfigMap.
- **Authentication bypass**: with login enabled, some API routes (including settings, buckets and notifications)
  could be reached without a token, through alternative spellings of the URL and through malformed request
  parameters. SSE tickets were also not reliably limited to the progress endpoint they were issued for. All releases
  from 0.2.2 to 0.5.0 are affected. Filtering URLs in a reverse proxy is not a sufficient workaround.
  If you ran an affected version with login enabled (`UI_USERNAME`/`UI_PASSWORD` or `DISABLE_AUTH=false`) where
  untrusted clients could reach the UI:
  - upgrade;
  - replace the saved Hugging Face token and any credentials in the proxy URLs, which were returned unmasked;
  - check the S3 and proxy settings, notifications and buckets for unexpected changes.
- **Saved secrets are no longer returned by the settings API** (breaking for API clients that
  read them). `GET /api/settings/huggingface` returns `***REDACTED***` instead of the token,
  and `GET /api/settings/proxy` replaces the password in a proxy URL (or a user name given
  without a password) with the same placeholder. The update and test endpoints accept the
  placeholder to keep the saved value, and so does the `hfToken` of the Hugging Face import. A
  saved proxy password is only reused while the scheme, user name, host and port are unchanged.
  A proxy URL that cannot be parsed is no longer written to the log, and the Settings page no
  longer offers to reveal a saved value.
- **The S3 secret key is no longer written to the container log.** On the first start with an empty data volume,
  earlier versions printed the new user, secret key included. The start-up script now reports in one line whether the
  user was created, already existed or could not be created, and why.
  **Logs of earlier versions may contain the key.** If others can read those logs, including copies kept by a log
  collector, treat the key as exposed and change it. Changing `AWS_SECRET_ACCESS_KEY` alone does not do that on an
  existing volume, see
  [Changing the S3 key of an existing volume](docs/deployment/configuration.md#changing-the-s3-key-of-an-existing-volume).
- **Local storage no longer creates folders or files outside its locations.** Uploads, transfers, imports and new
  folders now check where a path leads, symbolic links included, before they create anything.
- Local storage no longer reports the size, date, resolved path or existence of what a link outside a location points
  to, and refuses a `..` that follows a link in a path.
- **The Hugging Face token now stays with Hugging Face.** When a file download of an import was redirected to
  another host, such as the storage host that serves large files, the token was sent along. It is now only sent over
  HTTPS to the Hugging Face host. Gated and private models download as before.
- **The certificate of an HTTPS S3 endpoint given as an IP address is now checked against that address** when it is
  reached through a proxy. It was compared with the proxy's host name, so a certificate for the proxy's name was
  accepted and a certificate for the address was refused. This also applies to the proxy test in Settings.

- Dependencies of the web server with published advisories are updated: `ws`, `minimatch` and `glob`.

### Added

- **Native bucket notifications**: rules are stored and delivered by the storage engine
  (Ceph RGW), so `aws sns create-topic` and `aws s3api put-bucket-notification-configuration`
  work against port 7480 and share their configuration with the UI (#172). The UI and API
  offer specific events, a certificate verification setting, rule IDs and topic ARNs, the
  response time of the endpoint test, and show rules they cannot edit as read-only.
- `make test-integration` runs notification and listing tests against the real storage engine image.

### Changed

Upgrading from 0.4.x or 0.5.0: read [Upgrading to 0.6](docs/operations/migration-0.6.md) and, for notifications,
[Upgrading to native notifications](docs/operations/migration-notifications.md).

- **Breaking: delivery is synchronous.** Uploads and deletes wait for the webhook. A receiver
  that accepts the connection but never answers holds each write for about 5 minutes, and
  waits add up over all matching rules and over every object of a bulk delete.
  **Remove notifications you no longer use before upgrading.** There are no retries, and
  redirects are not followed.
- **Breaking: webhook payload.** `eventVersion` `2.2`, `eventSource` `ceph:s3`, `eventTime`
  often `"0.000000"`, more fields, and specific event names (copy, multipart completion,
  delete marker). Objects starting with `.` now raise events; files changed directly on the
  data volume no longer do.
- **Breaking: endpoints.** URLs with a user name or password, longer than 512 bytes (the
  supported maximum) or with an IPv6 literal are refused. Certificates are verified against
  the system CA bundle only, so one trusted only by the web server before (for example
  through the service account CA) now fails.
- **Breaking: API.** New rule IDs, additional response fields and error statuses (`409`,
  `501`, `507`), `404` from `GET` and `PUT` for a bucket that does not exist, and read-only
  rules that `PUT` leaves alone. A bucket holds a limited number of rules (about 9 on ext4).
- Notifications need the built-in storage engine.
- S4's code is under Apache 2.0 throughout: `frontend/LICENSE`, a leftover MIT text, is gone. The notice for the
  template that the frontend started from, and the licenses of the software in the container image, are in
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **Automatic import**: existing notifications are imported at startup, and the old file
  is kept as `notifications.json.migrated`. To go back, first remove the rules from RGW,
  then rename that file back.

### Removed

- `BUCKET_DATA_PATH`. `NOTIFICATION_STORE_PATH` is only read by the import.

### Fixed

- Cancelling a copy from S3 to local storage right after its start could crash the server, losing the running jobs. A
  download that fails before it is read now fails only its file.
- Cancelling a copy between local folders right after its start could leave a `.s4-upload-*.tmp` file.
- A copy, upload or import of a large file could sit in "transferring" for 5 minutes or more, with other jobs queued
  behind it, when the storage answered a part before taking it, for example with `503 Slow Down`. The answer is now
  acted on at once.
- Cancelling a copy while the storage was not answering a part left the upload in parts, and its connection, until the
  request timed out.
- A Hugging Face import whose download stops arriving now fails after 5 minutes of silence; before, it never ended.
  Without an answer to the questions before the download, it fails after 15 seconds.
- Importing a protected Hugging Face model without a valid token no longer logs you out: the API answers `403` instead
  of `401`. A private model without a token that may read it gets the same `403 HuggingFaceAccessDenied`.
- A Hugging Face import without a proxy no longer breaks off a download after a few seconds without data, as with a
  file that is slow to start, a pause in the middle of one, or slow storage.
- A redirect to an invalid address during a Hugging Face import no longer stops the server, with every running
  transfer: that file fails.
- A Hugging Face import into a bucket that is not there answers `404 NoSuchBucket`; before, each file failed with
  "UnknownError". An answer from Hugging Face without a list of files is reported as such, with `502`.
- An empty `PORT` now means port 5000, as documented, not 8080.
- Cancelling a copy or an import that had just ended no longer reports it as cancelled, and its files can no longer be
  deleted by the cleanup that follows a cancellation.
- In the file list, Space, the arrow keys and ranges act on the row that has the focus, also after rows were added.
  Ctrl+A in a text field selects its text.
- Focus stays on the page after a preview, a download, "Load more" and opening a folder. After a deletion, or when the
  focused row disappears, it moves to the row or card now at that place, else to the one before.
- "Delete" and "Copy to" take exactly the selected rows that are shown. Rows that have been deleted, are gone from a
  reloaded list or are hidden by the filter or a search leave the selection.
- Deleting keeps the pages that "Load more" has added.
- Cmd+A selects the rows on a Mac. The user guide lists the keys that the file list really has.
- A cancelled transfer no longer counts the files it did not copy as failed, in older records too.
- Narrow screens: names on cards are no longer broken after a few characters, and the upload dialog shows the file name.
  Japanese, Chinese and Korean table headers stay on one line, and "Watch" is in the status column of the transfers.
- Too many login attempts are reported as such. The upload button of "Upload multiple files" and the file details
  are translated.
- A server that does not answer the first requests of a page is reported (after 20 seconds, for the lists of storage
  locations after 60), with "Try again".
- The copy dialog shows the right percentage and number of skipped files after a lost connection, no longer says that
  0 files failed, and stays open when the cancellation does not reach the server. The history counts skipped files.
- A full disk, a read-only location and missing permissions are worded the same way in copy errors and new folders.
- Names are no longer squeezed into a few characters per line (below 992 px the file list leaves out the date to make
  room), `P.PNG` can be previewed, and an S3 error without a reason says its status.
- With only one of `UI_USERNAME` and `UI_PASSWORD` set, the log now says once, at start, that there is no login.
- A log folder that cannot be written, as on a read-only root file system, no longer stops the server. The access log
  is limited to 10 MB and one older file.
- A bad `LOG_LEVEL` or `MAX_CONCURRENT_TRANSFERS` is reported and the default used, a bad `PORT` stops the server with
  a message, and `MAX_FILE_SIZE_GB` accepts fractions (`0.05` did not limit anything).
- Copies between S3 buckets or folders keep the content type, the other content headers (`Cache-Control`,
  `Content-Disposition`, `Content-Encoding`, `Content-Language`, `Expires`), the user metadata and, where the service
  allows it, the tags.
- The notes printed by Helm name the route of the S3 API correctly.
- `/api/kernels` and `/api/terminals` no longer answer 500 when the last line of the access log is long, cut off or
  empty of meaning, and `DISABLE_AUTH` is read without regard to case and surrounding spaces.
- The labels of the container image name S4's own commit, version and build date instead of those of its base image.
- Everything in the file list works by keyboard again, and focus stays on the page after a copy or a deletion.
- Storage locations that fail to load are reported, with "Try again", instead of going missing or "does not exist".
- The Transfers page shows its rows on phones, and no longer says "No transfers yet" when loading failed.
- A copy whose progress connection breaks now reports whether it failed, goes on or is unknown.
- A copy that skipped files no longer says that it transferred them.
- The transfer history shows what was copied from where to where.
- Previews of SVG images and of images with `,` or `#` in the name work; the text preview follows the dark theme.
- A test URL or S3 endpoint that refuses credentials no longer logs you out; connection tests give up after 15 seconds,
  and a proxy test without a proxy no longer passes.
- An unreachable server is reported instead of showing the login page, and you return to the page you asked for.
- Clear messages for deleted files, wrong S3 keys, failed uploads, read-only or full storage and missing S3 folders.
- Long names no longer push buttons out of view, and several cut-off texts and buttons are readable.
- The Transfers page and the Hugging Face pattern fields are translated, and several messages are worded correctly.
- Closed networks no longer get an error on every page load for the GitHub star and fork counts.
- **Storage browser search**: clearing a search brings the whole list back; before, the page could say that the
  folder was empty, or keep only the matches. A search of one or two characters now loads each further page of a
  bucket once and can be cancelled; before, it asked for the same page over and over and listed it many times.
  Searching in local storage keeps "Load more", which a search of three or more characters used to hide.
- **File details and previews**: tags, metadata and previews that answer late are no longer shown for another file,
  so tags can no longer be saved to the wrong file.
- **Slow deletions**: a deletion that ends late no longer closes the dialog of the next one, or clears a selection
  made in another folder. Choosing the storage location that is already shown no longer empties the list.
- **Searching for non-Latin or special text**: a bucket search for three or more characters outside A-Z, digits,
  `. _ -` and spaces failed with an error and an empty list. Any text can now be searched for, up to 1024 bytes,
  whatever its case and however its accents are encoded. A short search now looks at names only, not at the folder
  path.
- **Large bucket searches**: results could be incomplete without saying so, and "contains" could drop matches when
  there were more than 500. The page now says when there is more to search and offers "Load more" to the end. When
  the limit of 5 searches a minute is reached it says so and keeps the rows. Local storage, where only the loaded
  files are searched, says that too.
- **New folder names** can be in any language and hold spaces and special characters; only ASCII names were
  accepted. Creating several local folders at once (`a/b/c`) works, and creating a folder inside another one while
  copying no longer puts a double `/` in the path. A name too long for the built-in storage is now reported as such.
- **File preview**: the editor's background workers were blocked by the Content-Security-Policy, with errors in the
  browser console.
- The status words in the upload dialog (queued, uploading, completed, failed) are translated.
- **After a deletion during a search**, deleted files and folders leave the list at once, also when the search
  limit keeps it from being loaded again; the page then says that the list may be out of date and loads it by
  itself. A bulk deletion that ends late takes only the deleted items out of the selection.
- **Folders listed twice**: on the built-in storage, a folder at the end of a page appeared again after "Load more".
- **A list that fails to load** says so, with "Try again", instead of "This folder is empty" or "No files match".
- **Names too long for the built-in storage** are also reported for large files and for copies and imports. An
  external S3 server's errors are passed on as they are.
- **Search** also ignores case for the Greek final sigma, "İ" and "ß".
- **New folder** in local storage: the dialog refuses the same percent-encoded names as the server, and says that the
  encoding is the reason.
- **File preview** shows non-ASCII text correctly, and opens `.bash` files.
- **Deleting a symbolic link on local storage deleted the file or folder it pointed to** and left the link behind
  (#190). Only the link is deleted now.
- **Symbolic links on local storage were missing from the file browser.** They are shown now: a link to a folder inside
  the storage location opens like a folder, and view, download and copy of a broken link or one that leads outside
  say why they fail.
- **Copying a folder silently left out its links**, so a Hugging Face snapshot folder copied nothing. Links to files
  inside the storage location are now copied as normal files; for the other links the transfer dialog says how many
  were left out, and why.
- **Overwriting a symbolic link with a transfer or import replaces the link**, broken or not, instead of failing or
  writing into the file it pointed to, which other links may share.
- A storage location that is itself a link, or is configured with a trailing or double slash, works.
- A rejected upload no longer leaves empty folders behind.
- The transfer conflict check finds files behind a link to a folder at the destination, which `overwrite` replaced
  without asking.
- Mistakes such as a name that is already taken, a path below a file or a refused transfer are answered with the
  matching `4xx` status instead of `500`.
- Uploading onto a symbolic link says that the name is taken.
- Copying a folder keeps its empty subfolders between all storage types: they were dropped from local to local
  storage, and an empty S3 folder was not copied to local storage, or, as a bare `name/` object, to a bucket.
- A `.s3keep` file with content is copied as it is. Copying it from S3 to local storage left it out, and from local
  storage to S3 emptied it.
- One subfolder of local storage that may not be read no longer stops the copy of the whole folder: it is left out, and
  the transfer dialog says so.
- A name that is too long is answered `400` instead of `500`.
- The dialogs act on exactly what they show: keyboard shortcuts such as Ctrl+A no longer work on the page behind a
  dialog, and "Delete selected" deletes what its dialog listed. A second click no longer starts a second copy or
  import, a new "Create Folder" dialog is no longer ignored while an earlier request is unanswered, and Escape in the
  folder dialog of "Copy to" closes only that. Of several requests for the same new local folder, one succeeds.
- A list that may be out of date after a deletion during a search stays marked so while the search text or mode is
  changed and changed back, and is not loaded again by itself when "Load more" has added rows: it offers "Reload".
  A preview of a UTF-8 file with a damaged or cut-off character no longer turns its whole text unreadable, and an
  unavailable location no longer shows the failure of the list before it.
- Cancelling "Copy to", or a copy that could not be started, keeps the selection.
- "Delete selected" in local storage counts an item that was gone already as deleted instead of reporting a failure;
  the API marks such a `404` with `"gone": true`.
- Notification messages no longer cover the "X" or the buttons of an open dialog: while one is open they appear at
  the bottom, and on a narrower window the dialog makes room for them.
- Hugging Face import: no empty bars are left after a failure or cancellation while the dialog was closed, a job
  cancelled elsewhere no longer warns for every file or blocks the next import, two imports are both followed, and
  a progress stream that fails is tried again instead of ending the following.
- Also translated: the notification drawer with its dates, the navigation and breadcrumb names, the words said
  before an alert or a dialog title, the warnings about storage that cannot be reached, and the "Logged Out" and
  "No storage available" messages. The page's `lang` follows the chosen language. The row checkboxes are named after
  their file or folder.
- Names that stayed English in other languages: the checkboxes of the file table, the "X" of dialogs, the
  notification button, drawer and alerts, the help button, the names of loading spinners and tables of storage
  locations, and "Unknown error" in the copy dialogs.
- The progress bars of a Hugging Face import are named by the path in the repository: files of the same name in
  different folders, such as `unet/config.json` and `vae/config.json`, no longer share one bar.
- A Hugging Face import that was cancelled from elsewhere is no longer asked for, or announced as cancelled, each
  time its dialog is closed.
- "Back" in the browser closes the "Copy to" dialog, with its folder dialog and questions, unless the copy has
  already been started; it no longer goes on with another folder and an empty selection, and closing it while the
  files are checked starts nothing.
- "Create Folder" no longer replaces an existing `.s3keep` object in S3 storage: it says that the folder already
  exists, as it now does for local storage too.
- The names that screen readers hear for the storage browser's buttons, tables and fields, the "Folder" label of the
  card view and the "Clear" button of the upload dialog are translated. The breadcrumb buttons are announced by
  their location and folder names instead of "location-name" and "folder-name".
- Uploads of the same name to two buckets no longer share their progress or get cancelled together: the upload
  progress and abort API take an optional `bucket` (without it they behave as before), and the page keeps a single
  upload's progress apart from that of the multiple upload queue.
- The dialogs for creating a folder, uploading a single file and importing a Hugging Face model close when the
  browser goes back or forward, instead of staying open over another folder. A running upload or import goes on, to
  the folder it was started in, and its dialog shows it when opened again.
- The status of each file in the Hugging Face import dialog, and the file count in the heading of the transfer
  progress dialog, are shown in the chosen language.
- The progress streams of the Hugging Face import and of the transfer dialog are closed with their dialog, when the
  page is left and after the job has ended, and are not opened again. Opening the import dialog again shows the
  progress; while it is closed, the end of the import is still reported.
- Watching a transfer that the server no longer knows no longer breaks the page.
- A folder made on S3 with "Create Folder" no longer shows its `.s3keep` marker as a file when opened. The API still
  lists it, and a `.s3keep` file with content is still shown.
- **Files went missing from lists after many multipart uploads** (the way large files are sent), or with
  more than about 100 buckets: a bucket could list only some of its files or look empty, even one you had
  not uploaded to, so copying a folder could leave files out. The files were safe, and a restart brought
  them back into the lists. It now takes about 100,000 multipart uploads since the last
  start instead of a few hundred or less; see
  [Troubleshooting](docs/operations/troubleshooting.md#files-missing-from-lists).
- **Deleting one object also deleted every object whose name started with it**, with the delete button as well as
  through `DELETE /api/objects/<bucket>/<name>`: deleting `report` also removed `report.pdf` and everything in
  `report-2025/`. **If you deleted files with an earlier version, check those buckets** for missing objects. Only a
  name that ends with `/` now deletes a folder, so **API clients that delete a folder must add the final `/`**. A
  folder deletion that fails in part now answers an error instead of success.
- The web page listed a folder's own marker object as a subfolder inside it, whose delete button removed the whole
  folder. After deleting a file or folder it now reloads the first page of the list, not the next one.
- A `DELETE /api/objects/<bucket>/<name>` request whose name was not valid base64 removed all objects
  of the bucket, and the same request to `/api/local/files/<location>/<name>` removed everything in the
  local storage location. API routes that need a name now answer 400 when it is empty or not base64.
- **Data loss: cleaning up a cancelled Hugging Face import deleted files that the import had not written.**
  **Delete All Downloaded Files** (`POST /api/transfer/:jobId/cleanup`) deleted the destination of every file of the
  job: files that were there before the import, including ones it had not reached yet, and after a cancelled transfer
  also files it had skipped, and the originals of files it had copied under a new name (the copies stayed).
  **If you used this button, or called the endpoint, with a destination that already held files of the same names,
  check that destination and restore what is missing.** Cleanup now deletes only files the job added. Files that
  replaced an existing one, or changed since, are kept ([details](docs/api/transfer.md#clean-up-transfer)).
- A cancelled transfer or import no longer leaves a partial local file, or destroys the file it was about to replace,
  and an upload from local storage to a bucket now stops when the job is cancelled.
  Overwriting a local file now needs free space for the whole new file, and fails with the old file intact if there
  is none. A restart during a job can leave hidden `.s4-upload-<uuid>.tmp` files
  ([as for uploads](docs/api/local.md#upload-file)). If the S3 credentials may not read objects, every object counts
  as replaced, so cleanup deletes none.
- Cancelling a transfer could crash the web server with an unhandled stream error (it restarted by itself).
- **Files over 1 MiB uploaded to local storage were cut** to their first 1,048,576 bytes, and the
  upload was reported as successful. **Upload every such file again** that was uploaded to local
  storage with an earlier version (delete or rename the cut copy first). Cut files are exactly
  1,048,576 bytes (`find <path> -type f -size 1048576c`). S3 uploads, transfers and Hugging Face
  imports were not affected by this limit.
- An upload over the maximum size now fails with 413 and stores nothing. S3 uploads through the
  UI's API were cut at 10 GB and reported as successful; their maximum is now `MAX_FILE_SIZE_GB`
  (default 20), like local uploads.
- A failed local upload (too large, aborted, disk full) no longer leaves a partial file.
- The storage quota is checked against the size of a local upload, not the maximum file size.
- The multiple file upload dialog shows why a file failed.
- A refused upload (name taken, file type, quota) of more than a few MB no longer hangs the browser.
- S3 uploads, transfers between buckets and Hugging Face imports to S3 are no longer limited to about
  48.8 GiB per file.
- With `HTTP_PROXY` set, or a proxy saved in Settings, the web server sent its requests to the built-in
  storage engine through the proxy, so buckets, objects, notifications and the import of old notification
  rules failed. Loopback addresses are now reached directly, except by webhooks.
- `NO_PROXY` and `no_proxy`, which were documented but ignored, are now honored
  ([supported entries](docs/deployment/configuration.md#hosts-reached-without-a-proxy)). **Test Proxy**
  reports that a test URL reached directly does not test the proxy, instead of sending it through the proxy.
- The webhook endpoint test takes the same proxy route as a delivery by the storage engine
  ([notification proxies](docs/api/notifications.md#proxies)).
- Object names that are exactly `.` or `..` are now refused as invalid, because they are relative path segments.
- Downloading a file from local storage returned `200` with an empty body.
- Downloading an object with a name outside Latin-1 (for example Chinese or Cyrillic) from a
  bucket returned `500`.
- Downloads from buckets and local storage now send the exact file name, including quotes and
  non-Latin characters (a browser may still replace characters it does not allow in a file
  name), and downloading a local directory returns `400`.
- A local file that grows while it is downloaded no longer sends more data than announced.
- Downloading or viewing a local file above `MAX_FILE_SIZE_GB` returns `413` instead of `500`.
- **Backup documentation**: the documented volume backup (`alpine tar`) did not keep the extended attributes where bucket and object metadata is stored, so no bucket is listed after a restore. **Make new backups** with the [corrected commands](docs/deployment/docker.md#volume-backup). For old archives, see [what can be recovered](docs/deployment/docker.md#backups-made-with-the-old-command).
- **Uploads from the web UI could be reported as successful without being stored**, when the file or
  folder name was, mostly, in a non-Latin script or contained a `?`. S3 and local storage were both
  affected, and so were viewing, downloading, deleting, tags, details and opening folders for such
  names. **Check that files uploaded from the web UI with such names are really there**, and upload
  the missing ones again.
- Folders with non-Latin names list their contents.
- The next page of a bucket listing failed with `400 InvalidContinuationToken` when the page before it
  ended on a name with a space, an accent, or other characters outside a small ASCII set, so the files
  after it could not be reached.
- **Local storage read `%` followed by two hex digits in a name as an encoded character**: `a%20b.txt`
  was not found, or viewing, downloading or deleting it reached `a b.txt` instead. Names are now taken
  as they are.
- Local storage converted names in decomposed Unicode (as made by macOS) to the composed form, so two
  files differing only in that form became one, and existing files with decomposed names were not found.
  Names are now kept as spelled.
- Folders with two dots in their name, such as `v1..2`, can be opened.
- Unknown addresses under `/api` answer `404` with a JSON error that says how to encode names, for every
  method. `GET` already answered `404`; other methods got the web page with status `200`. API clients that
  send standard Base64 must encode `/` as `%2F`, or use URL-safe Base64.
- Object keys up to the S3 limit of 1024 bytes fit in an address. The built-in storage engine itself
  refuses much shorter keys: 230 ASCII characters worked and 250 failed, and other scripts fit fewer.
- **Uploading several files could freeze the web page or leave files shown as queued**, and cancelling a single
  file upload did not stop it. The page now takes progress and result from the upload itself, and Cancel stops the
  upload. A file already sent whole may still be stored: the page then says so and reloads the list.
- Upload progress streams now always end, with the new statuses `failed` and `unknown`. Aborting an upload through
  the API stops only the uploads under the given key, removes their parts, and answers `409` if the object was
  stored all the same, or `502` if that is not known.
  Uploads of one object are stored one after another: while the storage does not answer for one, the next waits
  up to 30 seconds and then fails with `503`.
- **Uploading more than 20 files a minute to local storage failed** for the rest. The limit is now 1000 a minute, and
  beyond it the web page waits and continues by itself instead of marking files as failed.
- In the dialog for uploading multiple files, removing a file or closing the dialog did not stop uploads: the file in
  progress and the queued ones were still sent. Files already uploaded are kept.
- A file added again to that dialog stayed "queued" and was not sent.
- Changing folder now closes that dialog and stops its uploads, and leaving the page stops all uploads; the page
  says so.
- **The web page could list one bucket or folder while showing another**, when a list arrived after you had moved on,
  for example after an upload finished. Between buckets, deleting, downloading or copying a file then acted on
  the file of that name in the bucket shown, not the one listed. Uploads could go to the wrong folder.
- After an upload or after creating a folder, the list could jump to its second page.
- `ALLOWED_ORIGINS` was documented but had no effect: every origin was allowed. When it is set, only the listed
  origins (such as `https://s4.example.com`) now get CORS headers. If you already set it, check that every page
  that calls the API from another origin is listed. Without it nothing changes.
- An S3 endpoint with an IPv6 address, such as `http://[::1]:7480` or `http://[fd00::1]:9000`, can be used: requests
  to it failed with `getaddrinfo ENOTFOUND`.
- An upload request with more than one file could stay without an answer. The first file is stored and the request is
  answered; further files are discarded (send one request per file).
- The disclaimer in the web UI named the MIT licence. S4 is licensed under Apache 2.0.
- `HEAD` on the root of a local storage location (`/api/local/files/local-0/`) answered 400, unlike `GET`.
- With local storage locations inside one another (`LOCAL_STORAGE_PATHS=/data,/data/sub`), deleting the folder
  `sub` in `/data` deleted everything in the other location. Such a folder can no longer be deleted, and the server
  warns about the setup at start.
- Deleting in local storage lowered the upload quota's count by files that had never been added to it, and by one
  too many for a folder. Only what uploads added is now freed. The quota (10,000 files and 100 GB uploaded since the
  server started) is now documented.
- Uploads and transfers of files of 2 MiB or more to an `http://` S3 endpoint through a proxy failed
  (`XAmzContentSHA256Mismatch`, shown as an unknown error).
- A failed Hugging Face model lookup or token check now logs its status and reason.
- A private certificate authority from a mounted CA bundle (such as the Open Data Hub or service account ones) was
  not trusted for S3 connections or through proxies. The bundles now apply to every outgoing HTTPS connection of the
  web server, in addition to the default authorities, see
  [Private certificate authorities](docs/deployment/configuration.md#private-certificate-authorities). The
  connection tests in Settings now say when a certificate was refused, and why.
- A mounted CA file that holds no certificate in PEM form is now reported with a warning at start.
- A file that was removed outside S4 and uploaded again through another local storage location is no longer counted twice.
- A Hugging Face import that fails because a certificate is refused now says so.

## [0.5.0] - 2026-12-20

### Added

- **Transfer history**: queue-backed transfers and HuggingFace imports are recorded on the data
  volume (`/var/lib/ceph/radosgw/db/transfers.json`, 100 newest records / 30 days) and served by
  `GET /api/transfer/jobs` and `GET /api/transfer/jobs/:jobId`, so a finished or failed import can
  be reviewed after the progress panel is closed or the backend restarts. A new
  **Storage Tools → Transfers** page lists them, shows per-file errors and reopens the live
  progress panel for running jobs; a job interrupted by a restart is recorded as failed
  with an explicit error instead of staying "Queued" forever (#27).
- **Initial bucket value**: `helm install --set initialBucket=<name>` now creates one
  bucket after install from a `post-install` Job that calls the in-cluster S3 API with
  the chart's own Service host and Secret. Empty by default, built-in S3 engine only,
  install-only, and a re-install with the same name is not an error (#32).
- **Published Helm chart**: the `Publish Helm Chart` workflow pushes `charts/s4` to
  `oci://quay.io/rh-aiservices-bu/s4-chart` on every `v*` tag (or manual dispatch from
  `main`), gated on the chart version, `package.json` version and tag agreeing, so
  `oci://quay.io/rh-aiservices-bu/s4-chart/s4` is published on every `v*` tag (or manual dispatch from
  `main`), gated on the chart version, `package.json` version and tag agreeing, and is
  installable as `helm install s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version <ver>`
  without cloning the repository (#28).
- **HuggingFace import file filter**: `POST /api/objects/huggingface-import` accepts
  optional `include`/`exclude` glob patterns matched against each file's repository
  path (`*.safetensors` root-only, `**/*.safetensors` any depth; exclude wins), the
  import modal gains two pattern inputs, and the import response reports
  `fileCount`/`excludedCount` (#10). The import endpoint is rate-limited to 5 requests
  per minute per client IP (`429` with `retryAfter`) and rejects `!`-prefixed and
  brace-containing patterns (`400 ValidationError`).

### Fixed

- **Data volume extended attributes**: S4 now probes at startup that the data
  volume supports `user.*` extended attributes — RGW keeps bucket metadata in
  them — and stops with an explicit storage-requirement message instead of
  failing every bucket creation with a misleading `409 BucketAlreadyExists`.
  `S4_SKIP_XATTR_CHECK=1` bypasses the probe (#22).
- **S3 client on OpenSSL 3 / FIPS hosts**: the `Content-MD5` middleware is now
  installed only when the runtime's MD5 hasher can be constructed, so a runtime
  without a usable MD5 implementation skips the header with one warning instead
  of failing every S3 call. Current AWS SDK releases supply a software MD5
  fallback, so FIPS-enabled hosts keep the header (#24).
- **Settings round-trip**: saving Settings or clicking Test Connection with an untouched
  secret field no longer replaces the configured S3 secret with the `***REDACTED***`
  placeholder — the backend resolves the placeholder to the configured secret, and answers
  `400 InvalidSecretAccessKey` when no secret is configured (#20).
- **Copy Path**: works outside secure contexts (plain HTTP) and reports
  failure instead of failing silently (#19).
- **Bucket not empty**: deleting a bucket that still contains objects now shows a
  translated "Bucket not empty" message that says to empty the bucket first, instead
  of the raw `BucketNotEmpty` / `UnknownError` pair. The 409 itself is unchanged (#17).
- **Bucket delete cleanup**: deleting a bucket that S3 refuses — for example a non-empty
  bucket — no longer clears its notification configuration or stops its watcher; cleanup
  now runs only after the delete succeeds (#151).

### Changed

- **Image tag pinned to chart version**: `charts/s4/values.yaml` `image.tag` now defaults to `""`, so the rendered image is `quay.io/rh-aiservices-bu/s4:<chart appVersion>`; a chart release or `helm rollback` selects the matching image. Override with `--set image.tag=<tag>` when needed (#160).

- **Initial-bucket hook hardening**: the `initialBucket` Job no longer mounts a
  service-account token, runs with the chart's resource requests and limits, reads its S3
  credentials from a mode-600 `curl --config` file instead of the process arguments, and
  fails immediately with an error naming the missing key when `s3.existingSecret` lacks
  `AWS_ACCESS_KEY_ID` or `AWS_SECRET_ACCESS_KEY` (#154).
- **Startup xattr preflight**: the probe file is now created with `mktemp` under
  `buckets/` — the directory RGW stores bucket metadata in — instead of a fixed name at
  the volume root, so a pre-planted symlink cannot redirect the probe's write and the
  probe tests the path bucket creation actually uses. A volume whose `buckets/`
  directory cannot hold `user.*` xattrs now fails the preflight even if the volume root
  can (#154).
- **Theme control**: the header now has a single button that switches between light
  and dark theme instead of a sun/moon pair (#26).

## [0.4.2] - 2026-12-15

### Added

- **arm64 image build**: `docker/Dockerfile` can now build for `linux/arm64`
  (e.g. `podman build --platform linux/arm64 -f docker/Dockerfile .`). The
  Node.js runtime is selected from `TARGETARCH`; the RGW base image already
  ships both architectures. Builds without `TARGETARCH` still default to amd64.
- **Multi-arch publishing**: the `build-push` workflow now builds and pushes
  `linux/amd64` and `linux/arm64` as a single manifest list (arm64 under QEMU),
  so Apple Silicon and arm64 clusters no longer hit `ImagePullBackOff`. Each
  build is tagged with the short commit SHA, the `package.json` version and
  `latest`.
- **PR container build**: pull requests that change `docker/` build both target
  platforms without pushing, so a broken image build fails the PR instead of
  the next release.

### Changed

- **Dependency updates**: the pending Dependabot backlog is applied in one
  change — the backend minor/patch group plus `@fastify/static` 11 (dotfiles
  are no longer served by default), the frontend minor/patch group, jest 30,
  and `prettier` 3.10.3. The unused `@mui/material`, `@mui/icons-material`,
  `@emotion/react` and `@emotion/styled` packages were removed.

### Fixed

- **Production dependency audit**: cleared the advisories that made every CI
  run fail (`cross-spawn` 6.0.6 in the root tree, `ws`/`glob`/`minimatch` in
  the backend). `npm run audit` now reports 0 vulnerabilities in all three
  trees.

## [0.4.1] - 2026-11-10

### Fixed

- **S3 credentials rejected after restart** (`InvalidAccessKeyId` on every
  request with RGW logs repeating `failed to prepare statement for
  Op(PrepareGetUser); Errmsg -no such column: AccessKeyID`): the RGW user
  database's access-key join table could persist with a stale schema created
  by an older rgw build. rgw only re-creates missing tables at startup and
  never alters existing ones, so the broken schema survived restarts and
  every user-by-access-key lookup failed. The container entrypoint now
  detects and repairs the stale table (recreate with the expected columns and
  restore the access-key row) before starting RGW; stored buckets and objects
  are unaffected. A one-time manual recovery for already-deployed instances
  is documented in
  [Troubleshooting → S3 Credentials Rejected After Restart](docs/operations/troubleshooting.md#s3-credentials-rejected-after-restart-invalidaccesskeyid).

## [0.4.0] - 2026-11-09

> **⚠ BREAKING CHANGE — data loss**: 0.4 uses a new storage engine
> (IBM `rgw-standalone` base image with the native Ceph POSIX driver). Data
> written by 0.3.x or earlier is **not readable** by this version: buckets,
> objects, users and configuration from a prior installation will be lost on
> upgrade. There is no in-place migration — back up your data, undeploy the
> old release (including its data volume), and re-install/re-upload. See
> [Upgrading to 0.4](docs/operations/migration-0.4.md).

### Changed

- **Container base image**: RGW now runs from `icr.io/cpopen/ibm-ceph/rgw-standalone-rhel10:v9.9.2-27322`
  (IBM Storage Ceph 9.9.2 / Ceph Tentacle 20.2.2, UBI 10 minimal) instead of
  `quay.io/rh-aiservices-bu/radosgw-posix`. Binaries are renamed to
  `rgw-standalone` / `rgw-standalone-admin`, and the POSIX backend replaces
  the DBStore + POSIX filter combination.
- **RGW now uses the POSIX driver natively** (`rgw backend store = posix`):
  files inside the backend storage (`/var/lib/ceph/radosgw/buckets`) are
  directly readable on the volume as plain files — no RADOS layer — which
  makes inspection, backup and re-import with filesystem tools straightforward.
- **Process supervision**: the base image ships no init system (and no EPEL),
  so `docker/entrypoint.sh` now supervises RGW and Node.js itself with a
  bounded restart policy (`S4_MAX_RESTARTS`, default 3) and SIGTERM
  forwarding. `docker/supervisord.conf` was removed.
- **Node.js 22.15+ is required** (Node.js 20 is end-of-life). The builder
  stage, CI and the bundled runtime are aligned on Node.js 22.
- `@fastify/static` 9 → 10; the `setHeaders` callback now receives a
  `FastifyReply`, and the code uses `reply.header(...)`.
- Frontend build tooling: webpack 5.112, `copy-webpack-plugin` 14,
  `css-minimizer-webpack-plugin` 8, `webpack-dev-server` 6. The Monaco Editor
  import uses the package root to follow its new `exports` map.

### Removed

- **Bundled `s5cmd`** (#74): the debugging-only S3 CLI was dropped from the
  image. Clair read Go buildinfo out of the static binary and attributed ~40
  CVE findings to it (none reachable); all S3 operations use
  `@aws-sdk/client-s3` + `@aws-sdk/lib-storage`, which ship as backend
  dependencies regardless. Run S3 CLIs (mc, rclone) against the S4 endpoint
  from outside the pod — see
  [Container Architecture → S3 Debugging](docs/architecture/container.md#s3-debugging).

### Security

- Cleared all critical/high vulnerabilities from production dependency trees
  (root, backend, frontend): axios 1.21.0, fastify 5.12.7 (fast-uri,
  find-my-way), `@fastify/static` 10.1.8, lodash 4.18.1, js-yaml 4.3.2,
  form-data 4.0.6, ws 8.22.0, react-router 7.18.5, postcss 8.5.32,
  uuid 13.0.2, plus `dompurify` 3.4.17 and `qs` 6.17.1 overrides.
- Removed unused/abandoned ESLint config packages (`eslint-config-esnext`,
  `eslint-config-node`, `babel-eslint`, `eslint-plugin-node`,
  `eslint-plugin-babel`) and moved lint/test tooling out of
  `optionalDependencies`, so production installs no longer include the
  vulnerable `eslint`/`inquirer`/`tmp` chain.
- Added `.github/dependabot.yml` (npm, Docker and GitHub Actions) and a
  production-dependency audit gate in CI (`npm run audit`).
- Remaining `npm audit` findings are low-severity, dev-only advisories in
  jest/ts-jest with no valid upgrade path (npm only offers a downgrade).

### Fixed

- RGW user provisioning, S3 credentials and stored objects survive container
  restarts with the new POSIX backend (verified against the pulled base
  image).

## [0.3.2] - 2026-03-04

### Fixed

- Content Security Policy blocking resources by adding `useDefaults: false` to Helmet CSP configuration (#15)

## [0.3.1] - 2026-03-03

### Security

- Upgrade Fastify 4 to Fastify 5 to remediate CVE-2026-25223

### Changed

- Require Node.js 20 or later as the minimum supported version

### Documentation

- Update Node.js and Fastify version references across architecture and development docs

## [0.3.0] - 2026-03-03

### Added

- Bucket notification system with webhook delivery support
- Optional S3 API Route/Ingress for direct external access to the S3 endpoint

### Fixed

- HSTS header causing forced HTTPS redirects in non-TLS environments
- OpenShift liveness and readiness probes using an authenticated endpoint instead of the health endpoint

### Documentation

- Add S3 API Route and Ingress configuration documentation
- Add OpenShift quickstart deployment notes
- Fix broken documentation links

## [0.2.2] - 2026-02-10

### Added

- Internationalization (i18n) framework with multi-language support
- Language selector on the login page
- Web UI with storage browser for buckets and objects
- REST API backend with S3-compatible storage operations
- JWT-based optional authentication
- Helm chart for Kubernetes and OpenShift deployment

### Fixed

- Large file S3-to-S3 transfers failing by switching to stream-through approach
- PatternFly card layout warnings on mobile viewports
- Login error messages not using translated strings
- Folder name validation in the DestinationPicker component
- GitHub API calls proxied through backend for Content Security Policy compliance

### Documentation

- Add Helm quick start guide
- Remove cloud-specific storage class references from deployment docs

[Unreleased]: https://github.com/rh-aiservices-bu/s4/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/rh-aiservices-bu/s4/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/rh-aiservices-bu/s4/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/rh-aiservices-bu/s4/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/rh-aiservices-bu/s4/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/rh-aiservices-bu/s4/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/rh-aiservices-bu/s4/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/rh-aiservices-bu/s4/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/rh-aiservices-bu/s4/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/rh-aiservices-bu/s4/releases/tag/v0.2.2
