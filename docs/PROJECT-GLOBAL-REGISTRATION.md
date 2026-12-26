# Persistent local scope registration

Harness Buddy's resource library is shared within the explicitly selected private data home. Existing `init --project` updates the project's native guidance; that alone does not enroll a root in the registered-project inventory.

After previewing `harness-buddy setup --guided --core-only` and initializing the private library with `harness-buddy setup --guided --core-only --apply --plan-id <reviewed-plan-id>`, use the exact canonical absolute project root (not a symlink, junction, parent of the library, or library descendant). Preview each change without writes:

```sh
harness-buddy registrations register global --dry-run --json
harness-buddy registrations register global --apply --json
harness-buddy registrations register project --path /absolute/canonical/project --dry-run --json
harness-buddy registrations register project --path /absolute/canonical/project --apply --json
harness-buddy registrations list --json
harness-buddy registrations status --path /absolute/canonical/project --json
```

These are local CLI administration commands, not MCP capabilities; registrations import no resources, install no instructions or hooks, alter no package approval and do not start a host. Set the private `HARNESS_BUDDY_HOME` explicitly when operating a separate library. Registration files are local machine/library physical identity records, not portable access credentials. They are intentionally not migrated by the existing package backup/restore or cloud handoff; review and register exact roots again on the destination.

The global record identifies the current library; it isn't universal host registration. Each enrolled project has an independent canonical root and a stable path-derived project ID, valid only while physical identity remains current. Status reports the effective registered project ID and whether the global registration is inherited; the shared catalogue itself is still the selected library. Missing, moved or replaced roots are not silently rebound. A stale record remains visible until explicit removal. To remove an exact record:

```sh
harness-buddy registrations remove <registration-id> --dry-run --json
harness-buddy registrations remove <registration-id> --apply --json
```

Removal changes inventory only; it does not delete the project, project history, registry packages, global host configuration or native guidance. No automatic trust, admin elevation, native connection, host execution or OS-level project sandbox is implied. Configure each host through its own supported connector and owner consent; a trusted launcher selects the library and exact project. Use runtime (least privilege) MCP by default and admin mode only for specifically authorized maintenance. A project ID supplied by a tool caller is not proof of registration.
