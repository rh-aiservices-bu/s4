# Upgrading to S4 0.6

**Applies to**: upgrading from S4 0.4.x or 0.5.0. Coming from 0.3.x or earlier, follow [Upgrading to 0.4](migration-0.4.md): its data cannot be kept.

Data and settings are kept. Version 0.6.0 closes security holes and fixes faults that could lose files, so upgrade soon. The full list is in the [changelog](../../CHANGELOG.md).

## Before You Upgrade

1. **Helm with `s3.existingSecret`**: add `UI_USERNAME` and `UI_PASSWORD` to that Secret. Without them the web UI now refuses every request; before, it was open without a login.
   - Behind an OAuth proxy or another login of its own, set `auth.enabled=false` instead.
   - With the raw manifests in `kubernetes/`, the ConfigMap now demands a login too. To run without one, remove `DISABLE_AUTH` from it.
2. **Notifications**: remove the ones you no longer use. Uploads and deletes now wait for the webhook, and the payload has changed. Read [Upgrading to native notifications](migration-notifications.md).
3. **`ALLOWED_ORIGINS`**: it had no effect before. If you set it, check that it lists every page that calls the API from another origin.
4. **API clients**:
   - Deleting a folder through `DELETE /api/objects/<bucket>/<name>` needs a final `/` in the name.
   - Names must be valid Base64, URL-safe or with `/` encoded as `%2F`.
   - The settings API returns `***REDACTED***` instead of saved secrets.

## Upgrade

```bash
# Helm 3.14+
helm upgrade s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 -n s4 --reset-then-reuse-values
```

For a container, start `quay.io/rh-aiservices-bu/s4:0.6.0` with the same data volume and settings.

## After the Upgrade

Earlier versions could expose secrets or damage files without an error. Check what applies to you:

| If you                                                                          | Then                                                                                                                             |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| ran 0.2.2 to 0.5.0 with a login, where untrusted clients could reach the web UI | replace the saved Hugging Face token and proxy passwords, and check the settings, notifications and buckets                      |
| keep container logs that others can read                                        | [change the S3 key](../deployment/configuration.md#changing-the-s3-key-of-an-existing-volume): it was printed at the first start |
| uploaded files over 1 MiB to **local storage**                                  | upload them again if they are exactly 1,048,576 bytes: `find <path> -type f -size 1048576c`                                      |
| deleted single objects from buckets                                             | check for missing objects whose names start with the deleted name                                                                |
| used **Delete All Downloaded Files** after a cancelled import                   | check that destination for files that were there before                                                                          |
| uploaded files with non-Latin names, or a `?` in the name, from the web UI      | check that they are there                                                                                                        |
| made volume backups with `alpine tar`                                           | make new ones with the [corrected commands](../deployment/docker.md#volume-backup)                                               |

Do not enable versioning on buckets of the built-in storage, see the [FAQ](faq.md#does-s4-support-s3-versioning).

## Going Back

Data stays readable by 0.5.0. If you use notifications, first follow [Going back to the old version](migration-notifications.md#going-back-to-the-old-version), or every event arrives twice.
