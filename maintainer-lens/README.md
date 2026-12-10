# Maintainer Lens

Inspect known npm advisory findings inside `package.json`. Maintainer Lens reads the manifest and lockfile, traces affected versions to direct declarations, and keeps unchecked paths and versions visible.

## Use the extension

1. Install the VSIX with **Extensions: Install from VSIX** in VS Code 1.95 or newer.
2. Open your project folder and its `package.json`. The extension resolves supported lockfile paths locally.
3. Run **Maintainer Lens: Check Locked Dependencies with OSV** in a trusted workspace, or **Maintainer Lens: Load Offline Advisory Snapshot** with a compatible local JSON file.
4. Hover over a dependency or select an inline hint to see its evidence. Use **Open Dependency Graph** to explore linked packages, **Inspect Current Manifest** for a text report, **Open Affected Lockfile Entry** to jump to a finding, or **Export Manifest Evidence** to save a JSON report with input hashes.

Hints show the highest available CVSS base score and whether findings are direct or transitive. A package may appear under several declarations when several routes introduce it. High and critical findings also appear in Problems. Enable VS Code’s inlay hints if the inline labels are hidden. Reports include the exact version, advisory and alias IDs, score vector where available, check date, lockfile location, and shortest supported path per introducer.

OSV requests happen on command and send exact public npm package names and versions. The extension uses explicit public npm tarball URLs from the lockfile to admit subjects. Use **Save Offline Advisory Snapshot** to retain the checked versions and their observation times. Offline snapshots stay local. A snapshot with an empty advisory list for a subject records a checked negative for that version. An omitted subject stays unchecked. The snapshot contract is in [advisory-snapshot-v1.schema.json](schemas/advisory-snapshot-v1.schema.json).

```json
{
  "schemaVersion": 1,
  "observedAt": "2026-12-10T09:00:00Z",
  "checks": [
    { "name": "example-library", "version": "1.0.0", "advisories": [] }
  ]
}
```

## Current support

Maintainer Lens supports `package-lock.json` v2/v3 for local npm root projects and workspace importers with literal paths or single-segment `*` patterns, including npm `overrides` (version-scoped, nested, `$reference`, and `npm:` alias rules). It follows regular production and root development dependencies within supported inputs. Peer and optional paths, workspace links, shrinkwrap, certain conditional records, and other package managers are reported as outside scope. A changed manifest must match the selected lockfile before new findings can be attributed. Previously verified findings remain labeled with their older lockfile while a new resolution is pending in the same editor session. The term **checked** means an advisory lookup for an exact public version, within the selected evidence and scope.

The graph emphasizes documented finding paths and shows up to 100 package occurrences. The text and exported reports include the full analyzed scope. See the [product plan](../docs/maintainer-lens-vscode-implementation-plan.md) and [architecture decisions](../docs/maintainer-lens-architecture-decisions.md).

## Review changes and compare projects

1. **Save Comparison Baseline** while the manifest and lockfile agree. The baseline contains the manifest and lockfile files, so keep it local when they contain private information.
2. **Review Dependency Upgrade** lists a bounded set of published candidates and checks direct advisory matches. Preview an exact pin. Applying the proposed edit changes only the declaration. Run your package manager to resolve dependency paths. **Check Proposed Dependency** is available for a typed version or range before a matching lockfile exists.
3. **Compare With Saved Baseline** uses the same advisory evidence for both versions. It reports added, persistent, cleared, and unresolved findings with routes for each side. Open the path lists in the IDE diff editor or export the comparison with input fingerprints.

**Show Workspace Findings** summarizes coverage and findings across the workspace using available evidence. **Refresh CVE Context from CISA and FIRST** optionally adds dated KEV and EPSS signals for known CVE IDs. These signals are separate from CVSS and do not estimate the likelihood of compromise in the workspace. [CISA catalog mirror](https://github.com/cisagov/kev-data), [FIRST EPSS](https://www.first.org/epss/)

**Compare Maintainer Review Plans** compares equal budgets across selected applications. Enter two account lists or compare a baseline ranked by application coverage with a greedy selection. The report includes witnessed paths and bounds that retain incomplete projects. Load a [maintainer snapshot](schemas/maintainer-snapshot-v1.schema.json), or explicitly collect exact-version observations from the public npm registry in a trusted workspace. You can export both the observations and the comparison. Maintainer associations are observations and do not establish publishing authority.

## Install in Antigravity IDE

Install the same VSIX with **Extensions: Install from VSIX** or Antigravity IDE’s `--install-extension` command. Open a project folder and its `package.json`. The Maintainer Lens commands appear in the Command Palette.

## Build from source

Use Node.js 22 or newer for development and packaging. The VSIX bundles the runtime libraries.

```sh
npm ci
npm run check
npm test
npm run package:vsix
```

To run the bundled code in a development host, run `npm run build` and open it using VS Code’s `--extensionDevelopmentPath` option pointing to this directory. The automated checks exercise the analysis engine and snapshot and advisory handling independently of the editor.
