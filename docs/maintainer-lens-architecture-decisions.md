# Maintainer Lens Product and Architecture Decisions

The first implementation checkpoint connects a real `package.json` to a compatible npm lockfile, checks eligible locked dependencies, and exposes findings and their dependency paths inside VS Code. The [implementation plan](maintainer-lens-vscode-implementation-plan.md) defines the full public release. The checkpoint is for local use and iteration before that release.

## Product decisions

| Decision | Reason | Completion signal |
| --- | --- | --- |
| Start in the manifest editor | Developers choose and update dependencies in this file. A finding should lead back to the declaration they can act on. | A developer can move from an inline hint to the exact affected occurrence and its introducers. |
| Separate graph evidence and advisory evidence | A valid lockfile path can exist while provider evidence is incomplete. A provider error must remain distinguishable from zero matches. | The UI distinguishes checked subjects, stale advisories, unchecked subjects, and unresolved paths. |
| Resolve only recorded npm inputs | Local lockfile analysis is useful without installing packages or running workspace code. | Hoisted packages, nested copies, and shared transitives retain occurrence identity and valid edges. Unsupported inputs show a reason. |
| Use a native editor interface first | Inlay hints, hovers, diagnostics, and commands give a small end-to-end surface. The same result model can feed the visual graph. | The first checkpoint is usable through VS Code commands and the editor without a browser view. |
| Require an explicit online request | A lockfile can contain private names or registry-specific artifacts. | The extension reads project files locally, contacts OSV only after a user request, and sends only eligible exact public package coordinates. |

The integration sequence is engine and provider, native editor actions, linked graph and comparison, then upgrade verification and the multi-project review planner. The public release decision depends on all of those workflows, independent evaluation, and installable packaging.

## Component boundaries

1. **Manifest adapter** parses the editor buffer and attaches UTF-16 offset ranges to declarations. It rejects malformed input and repeated dependency groups or names that would make attribution ambiguous.
2. **npm resolver** accepts parsed inputs with no editor dependency. A project folder and importer identify the resolution scope. Each locked occurrence keeps its location, name, version, and public identity status. The graph retains edges even when several paths converge on one occurrence.
3. **Advisory adapters** translate public `npm` coordinates into checked records. The OSV adapter validates the response and converts each subject independently. The offline snapshot adapter accepts explicitly checked subjects and their findings. An omitted subject remains unchecked.
4. **Analysis engine** combines exact occurrences, paths, and checks. It deduplicates findings by advisory identity per occurrence and shows a shortest supported path for each direct introducer. The graph remains available for alternate path exploration.
5. **VS Code host** discovers the nearest eligible npm project, reads through the filesystem API, and maps findings to the editor. It refreshes on manifest and lockfile changes and discards outdated results. The host owns all network and persistence decisions.

## Persistence decision

Use the workspace’s manifests and lockfiles as source data, a versioned JSON document for offline evidence, and a bounded in-memory cache for user-requested OSV checks. A database would add setup and migration work before there is a need for cross-session querying. Keep stored evidence portable and importable first. Consider SQLite if retained workspaces and snapshot history make indexed historical queries necessary. The existing research SQLite archive stays separate from live extension data.

| Record | Identity and storage | Invariants |
| --- | --- | --- |
| `Declaration` | In memory, by dependency group and manifest name | Retains requested specifier and editor range. A declaration never implies an installed version. |
| `Occurrence` and `Edge` | In memory, by importer-relative lockfile location and directed endpoints | Exact package name and version remain distinct from node placement. Paths retain direct introducers and stop at unsupported edges. |
| `AdvisoryCheck` | In memory, by exact public package name and version | A successful lookup contains zero or more advisories and an observation time. Failed and unrequested subjects remain unchecked. |
| `AdvisorySnapshotV1` | User-selected JSON file, with its URI stored in VS Code workspace state | Contains a schema version, snapshot observation time, and one record per exact npm subject. An empty advisory array means the snapshot explicitly checked that subject. Size and validity are checked at the import boundary. |

The scan scope and source eligibility rules belong in the resolver result. The UI may filter findings for display while preserving the underlying graph and advisory data. The lockfile, project paths, registry URLs, and source code stay out of provider requests. Optional, peer, override, workspace-link, and registry ambiguity cases stay visible until the resolver can establish their semantics.

## Initial packaging and verification

Use TypeScript with a pure engine and a bundled desktop extension host. Use `jsonc-parser` for source offsets and npm’s `semver` library for version checks. Bundle runtime dependencies into the VSIX so scanning does not depend on the workspace’s Node modules. Keep developer dependencies pinned in the product directory and keep the research workspace independent. [VS Code bundling guide](https://code.visualstudio.com/api/working-with-extensions/bundling-extension), [npm lockfile format](https://docs.npmjs.com/files/package-lock.json/), [OSV batch query](https://google.github.io/osv.dev/post-v1-querybatch/)

## First graph view

The graph reads left to right from importer to package occurrence. Its visual hierarchy comes from directional edges and the selected path. In a dark theme the fallback colors are ink `#111927`, panel `#1b283a`, direct route `#79b8ee`, advisory `#f3b35a`, and text `#e8eef8`. Use the editor theme tokens where available. Use the editor’s font for controls and its monospace font for package coordinates. Put the package and lockfile details beside the graph, with a keyboard accessible occurrence selector. Avoid dashboard cards and animated layouts. The initial Cytoscape view prioritizes paths with findings and limits the number of displayed occurrences. The text and exported reports retain the full analysis scope. An ELK layout and synchronized comparison remain separate work.
