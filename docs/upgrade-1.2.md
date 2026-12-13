# Stichpunkt 1.2.0 upgrade and rollback

One folder tree serves all readers and clients. The root `MANIFEST.md` remains the only source of space rules. The console, REST and MCP read that file. Existing folders, page links, collections, history and authentication settings need no conversion. A fresh installation can still start with defaults before its first manifest is written.

![Desktop navigation in a synthetic field guide](assets/shared-knowledge-desktop.png)
![Mobile navigation in the same guide](assets/shared-knowledge-mobile.png)

## Before upgrading or restoring

1. Preserve a consistent snapshot of the resolved space, including the original manifest, attachments, hidden files, `.history` and a consistent SQLite backup (including an external `COLLECTIONS_DB` if configured). Retain the previous application build and configuration. Verify that the snapshot restores into an isolated directory. Never overlay a running space or put a backup under its served tree.
2. In a checkout of 1.2.0 with Node 22 or later, run `npm ci`, then `npm run check:upgrade -- /absolute/path/to/isolated-restore`. The check reads Markdown using the app's scan rules. It prints counts only, opens no database, starts no service and changes no files. A nonzero exit blocks the upgrade. Check directory access, the original root manifest, malformed frontmatter and [legacy rule precedence](manifest.md#compatibility-with-older-manifests).
3. Review any effective `working` pages privately in the isolated copy. Keep unapproved material in a protected archive outside the served tree. Only include individually approved pages in a new candidate. Never strip old mappings first. The check cannot infer lost classifications or detect sensitive content by meaning. If metadata is missing, recover the matching original manifest and review the inventory before proceeding. Check attachments, revisions and collections separately.
4. Empty old declarations and labels can remain. Remove obsolete entries only after review, preserving owners, validation rules and the single valid root file. Recheck the candidate. Keep proxy authentication, bearer credentials, editor settings and permissions unchanged. Test a separate instance with its own database and no live fallback. Verify navigation, search, links, collections, `read_page`, manifest hash agreement and unauthorized responses before an approved cutover.

## Runtime protection

A detected legacy working page or invalid manifest without a last valid version stops normal requests with HTTP 503 (`upgrade_required`). Machine requests still need authentication first. A write that would create a working page returns 409 before writing. Legacy flags cannot enable a second view. The app ignores old sidebar preferences and uses new offline cache names. Reload installed clients online to activate the updated worker. Previously downloaded files and older clients remain subject to the original device access controls.

## Rollback

Stop writes during an approved cutover. If rollback is needed, preserve any newer changes separately, restore the previous build and its matching configuration against a verified copy of the pre-upgrade snapshot, including the matching SQLite backup and history. Check access, links, search, manifest hash and collection counts before resuming traffic. Reconcile newer changes separately. Version 1.2 adds no database migration or destructive content conversion.
