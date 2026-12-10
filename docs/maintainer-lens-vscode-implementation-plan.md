# Maintainer Lens VS Code Extension Implementation Plan

Maintainer Lens is an open source VS Code extension for making npm dependency security decisions while editing `package.json`. A developer can see the severity of known findings beside a declaration, trace a finding to an exact locked version, inspect an upgrade candidate, and verify the outcome after the lockfile changes. Teams can use the same engine to compare upstream maintainer review plans across their own projects. The extension and its evaluation form the basis of an Original Software Publication for SoftwareX.

## Product scope and release criteria

The first public release is a complete npm workflow. It covers root projects, npm workspaces, and multiple workspace folders with `package-lock.json` v2 or v3. It includes inline hints, an advisory and evidence dashboard, a 2D dependency graph, upgrade review, lockfile comparison, offline analysis, export, and a workspace review planner. The release needs no account or hosted application. Document support by input format and dependency class, including how conditional, unsupported, and inconsistent inputs affect coverage.

The main users are JavaScript developers selecting or updating dependencies, application security teams triaging findings across services, and researchers comparing review coverage. The everyday entry point is `package.json`. The dashboard is for workspace triage. The review planner is for choosing what to review with a limited number of slots.

Ship once a developer can install the extension, open their own supported workspace, trace an advisory to its exact dependency occurrence, review an upgrade, verify a changed lockfile, and export the result. A reviewer must also be able to replay a comparison with local inputs and a frozen advisory snapshot. Keep pnpm, Yarn, and the optional 3D overview on the expansion roadmap, with format specific validation before each is released.

## Developer workflows

| Situation | User experience | Evidence required |
| --- | --- | --- |
| Open `package.json` | See one compact hint beside each affected declaration. Open the hover or Problems panel for details. | Match the project and importer to a lockfile. Identify the affected exact package version and show whether it is direct or transitive. |
| Add or edit a dependency | Check a proposed exact version, or show that the proposed range allows known affected published versions. | Use the proposed specifier and a dated advisory or registry snapshot. Label a version observed through a dist tag as a candidate. Keep existing locked results visible until a matching lockfile is available. |
| Investigate a transitive finding | Open Dependency Paths, expand alternate paths, and jump to the root declaration or lockfile entry. | Retain each supported dependency edge and its source location. Count direct introducers separately from affected occurrences and distinct advisories. |
| Review a possible upgrade | See current and proposed versions, published fix information, range compatibility, and an editable diff. | Use the advisory and published version metadata. State which candidates were checked and whether the entire resulting dependency graph has been verified. |
| Refresh the lockfile | See findings that appeared, cleared, persisted, or became unresolved. Open the path behind each change. | Compare the selected baseline and new files against the same advisory snapshot and analysis scope. |
| Review several applications | Filter the dashboard by project, dependency scope, advisory severity, and evidence status. Compare two maintainer review plans. | Preserve project and importer identity. Distinguish missing input, unsupported paths, and provider failure from absence established within scope. |

Illustrative editor hints, rendered by VS Code beside the declarations:

```text
"web-framework": "^4.2.0"    HIGH 8.1 · 2 transitive findings
"request-client": "^2.8.0"   CRITICAL 9.8 · direct · fix available
"data-utils": "^3.1.0"       Range changed · lockfile pending
```

Start with hints for findings and actionable coverage gaps. Put successful checks without advisory matches in the hover and dashboard by default. Use a single diagnostics collection and one summarized diagnostic per relevant declaration. Let users choose the visible severity threshold. Do not let presentation filters change the analysis or export. Support keyboard navigation and screen reader access through the equivalent findings and path lists.

### Upgrade review and verification

1. Open candidate versions from a hint, hover, or command. Include the smallest verified published fix candidate when the advisory identifies one, and any candidate that remains within the existing range. Show major changes and known candidates with remaining findings.
2. Clearly label the check scope. An exact candidate can be checked for direct advisory matches. A complete transitive result requires a corresponding resolved graph. In a range, distinguish the specific published versions checked from versions the resolver may select later.
3. Preview the manifest edit using VS Code’s diff editor. Allow the developer to apply that edit explicitly as an undoable `WorkspaceEdit`. Preserve formatting and verify the document version before applying. When the issue is transitive, identify the direct introducers and explain which changes still need verification. Keep changes to overrides under the developer’s control.
4. Watch for a matching lockfile change or allow the developer to select a candidate lockfile. Rebuild the graph and verify the result. Compare against a chosen local baseline or saved snapshot. A finding that vanishes because coverage dropped is **unresolved after change**. A duplicate occurrence on another supported route keeps the finding open.

Acceptance case: two direct dependencies introduce the same affected transitive version. After one direct dependency changes, the report retains the finding and identifies the surviving introducer. After the last affected occurrence disappears from a complete in-scope comparison, the report marks that match as cleared. Repeat with a stale lockfile and an unsupported edge to verify the two incomplete states.

## Severity, advisory data, and evidence

Use the highest eligible published CVSS base score for findings associated with each declaration. In the details, retain the contributing advisory, score, vector, version, and source. Select the score for an advisory with a documented deterministic source policy, and preserve conflicting published scores in the evidence view. Label known findings without a numeric score as **Unscored**. FIRST’s bands are Low 0.1–3.9, Medium 4.0–6.9, High 7.0–8.9, and Critical 9.0–10.0. A CVSS value of 0.0 belongs to the scoring scale and differs from an empty result, missing data, or an unchecked package. [FIRST CVSS specification](https://www.first.org/cvss/v4.0/specification-document), [CVSS user guide](https://www.first.org/cvss/v4.0/user-guide.html)

| Signal | Source | Presentation |
| --- | --- | --- |
| Exact-version advisory match | OSV, including upstream advisory references and aliases | Advisory ID, affected version, severity, fixed versions where provided, and check time. Record withdrawn records and alias deduplication consistently. |
| Known exploitation | CISA KEV, joined through a recorded CVE | **Known exploited** flag with source and snapshot date. Lack of a listing leaves exploitation status unconfirmed. |
| Exploitation estimate | FIRST EPSS, for a recorded CVE when a score is available | Dated estimate of exploitation activity in the next 30 days. Display separately from advisory severity and project-specific exposure. |
| Dependency context | Manifest and lockfile evidence | Show exact version, package occurrence, importer, dependency scope, direct introducers, and path. Declared production scope describes the graph inputs. Runtime use and exploitability require separate evidence. |
| Maintainer association | Dated exact-version npm registry metadata | Documented association for review planning, with observed date and source. Publishing authority and account security require independent evidence. |

Use OSV exact-version lookups and preserve per-subject results even when the request is batched. Fetch advisory details where needed. Record provider time, snapshot version or checksum, and the coverage of the response. Serve frozen offline snapshots for repeatable comparisons. Live checks require an enabled network mode. Keep package vulnerability severity, exploitation evidence, workspace scope, and upstream account observations as separate fields. [OSV batch API](https://google.github.io/osv.dev/post-v1-querybatch/), [OSV advisory details](https://google.github.io/osv.dev/get-v1-vulns/), [CISA KEV](https://www.cisa.gov/known-exploited-vulnerabilities-catalog), [FIRST EPSS data](https://www.first.org/epss/data)

Keep resolution, advisory coverage, and change status separate in the model. A locked occurrence can have an advisory match and also have incomplete alternate path coverage. A stale cached result still shows when it was checked. An exact-version provider miss with a successful lookup can say **No known findings in checked scope**. A provider timeout, unsupported source, ambiguous registry, or unproven version remains **Unchecked** or **Partial** with a reason. Missing scores, missing paths, and missing advisories have distinct meanings.

## Graphs and workspace views

| View | Default layout and interaction |
| --- | --- |
| Dependency Paths | Layered left to right from the selected importer to direct dependencies and exact transitive versions. Highlight a short evidence path, show all known direct introducers in a list, and expand alternate routes on demand. Arrow direction and node type stay consistent across views. |
| Compare Lockfiles | Preserve common nodes in similar positions. Show added, removed, and changed paths with labels and markers in addition to color. Let users focus on remaining paths or restore surrounding context. |
| Workspace Findings | Native sidebar grouping by project and finding, with a sortable editor view for coverage, severity, source freshness, and dependency scope. Selecting a row focuses the graph and editor location. |
| Review Coverage | Matrix of applications and selected plans. A cell opens the underlying path or gap. A budget control updates the summary and coverage counts. Keep unresolved applications in the comparison denominator. |

Use Cytoscape.js with an ELK layered layout in a VS Code editor webview. Start with the selected subgraph and virtualize the findings list. Compute path results in the engine so the UI can cap displayed paths without changing the result. Preserve distinct lockfile occurrences under grouped nodes, and make the result available through a text path list. Respect light, dark, and high contrast themes, use markers as well as color, and avoid automatic animation that makes paths hard to follow. [Cytoscape.js](https://js.cytoscape.org/), [ELK layered layout](https://eclipse.dev/elk/reference/algorithms/org-eclipse-elk-layered.html), [VS Code webview guidelines](https://code.visualstudio.com/api/ux-guidelines/webviews)

Consider an optional 3D overview after the 2D graph is in use. Give the three planes explicit meanings, such as selected applications, shared package versions, and advisory matches. Select any connection to open its 2D evidence path. Evaluate whether it improves a specific overview task, such as identifying applications that share an affected version.

## Architecture and reuse

| Component | Responsibilities |
| --- | --- |
| Workspace adapters | Find the correct project root and importer for each file. Parse live manifest text with source offsets. Read lockfiles through the VS Code filesystem interface. Detect conflicts, invalid inputs, and incomplete evidence. |
| Analysis engine | Represent declarations and resolved occurrences separately. Retain valid edges and source locations. Compute ancestor paths, coverage, advisory associations, and change sets independently of the editor. |
| Providers and cache | Import offline snapshots and refresh eligible public metadata. Deduplicate requests, cap concurrent work, support cancellation, and distinguish errors from negative results. Cache by provider, subject, and snapshot or observation version. |
| Extension host | Manage configuration, editor events, hints, diagnostics, commands, and authorized edits. Invalidate old results after file changes or branch switches. Pass versioned result messages to the webview. |
| Reporting | Export machine readable JSON and a Markdown summary. Record input hashes, resolver and extension versions, scope, snapshot dates, and coverage counts. Allow local paths and account identifiers to be redacted in shared output. |

Package the engine independently of VS Code APIs so the same analysis can later serve a CLI or CI action. Use `jsonc-parser` for source offsets and `node-semver` for npm range semantics. Read project files as data and keep the normal scan independent of package installation, project scripts, and a system npm executable. Prototype with npm’s virtual tree as a reference for edge agreement. Keep request routing explicit, prevent queries for ambiguous or private identities by default, and send only the eligible public package coordinates needed for a lookup. Offer workspace-only offline mode with imported snapshots. Bundle webview resources and apply VS Code’s content security policy and Workspace Trust guidance. [VS Code extension API](https://code.visualstudio.com/api/references/vscode-api), [Workspace Trust guide](https://code.visualstudio.com/api/extension-guides/workspace-trust), [jsonc-parser](https://github.com/microsoft/node-jsonc-parser), [node-semver](https://github.com/npm/node-semver)

Build on the existing [npm path checker](../scripts/consumer_lock_evidence.cjs), [npm workspace and override development code](../scripts/consumer_npm_development.cjs), [Arborist cross-check](../scripts/compare_consumer_parsers.cjs), and [portfolio comparison](../scripts/consumer_holdout.py). The current checker retains one shortest witness per location and focuses on mandatory production paths. The extension needs validated support for additional dependency classes and must retain alternate edges. Pin dependencies in the new package and leave the published research replay inputs and protocol code versioned as they are. Cross-check any port against the frozen fixtures and outputs.

### Review planner

Let users select workspace projects and compare two supplied lists at the same review budget. Add a reproducible baseline and a coverage based selection, with deterministic tie breaking and support limited to the projects the user selected. Define a documented hit as at least one supported path to an exact package version with a dated association in the selected list. Report covered in both, covered in just one, and documented absence where supported. Preserve each incomplete application’s feasible outcomes and the resulting bounds on gross turnover and signed net change.

Keep the project and snapshot constant for the two plans. Package-name grouping in the UI should preserve the exact dependency path used as evidence. When replaying the research comparison between name-derived and version-derived plans, evaluate both plans against the same consumer evidence. Use a separate view and vocabulary for advisory findings and the review budget. [Study protocol and replay guide](../research/consumer_holdout/README.md)

## Implementation sequence and checkpoints

| Stage | Deliverable | Completion check |
| --- | --- | --- |
| 1. Project and model | Extension package, reusable engine boundary, versioned result types, and documented input support. | A clean checkout builds the package. The engine can ingest fixture files without VS Code and reports the correct project, importer, dependency scope, and evidence status. |
| 2. Resolver and advisory layer | npm root and workspace adapters, edge graph, OSV and offline provider, score handling, and a cache. | Expected paths match independently checked fixtures. Duplicates, aliases, scoped packages, malformed files, stale inputs, private sources, withdrawn advisories, and provider failures have documented results. |
| 3. Editor workflow | Inline hints, hovers, diagnostics, commands, and workspace findings tree. | Unsaved edits, stale responses, branch switches, and several workspace folders preserve correct source locations and current findings. Keyboard users can access the same decisions. |
| 4. Upgrade review | Candidate selection, manifest diff, undoable edits, and baseline comparison. | Direct and transitive cases distinguish documented clearance, persistence, newly matched findings, and unresolved outcomes. Only explicit user actions change the manifest. |
| 5. Investigation and planning | Linked graph and evidence views, workspace exports, and the fixed-budget planner. | A user can trace alternate introducers, audit the reason for a coverage switch, and reproduce a result from saved inputs and policy. |
| 6. Release and evaluation | Tagged source, installable VSIX, Marketplace listing, documentation, attribution, and evaluation artifacts. | Someone outside the project can install and use the full workflow on a supported workspace. The paper’s results can be recreated using the matching release and recorded inputs. |

Start implementation with the model for **requested specifier, locked occurrence, proposed candidate, and advisory finding**. Then connect one supported project through manifest parsing, lockfile resolution, advisory matching, and inline hints. Treat that path as the first internal integration checkpoint. Stages 4 through 6 complete the developer workflow and publication release.

## Validation and SoftwareX submission

### Engineering validation

- **Graph correctness.** Create fixtures for shared and nested occurrences, two versions of one package, cycles, workspace links, aliases, optional and peer cases, overrides, and stale lockfiles. Use expected edges and paths as ground truth. Check `npm explain` or Arborist where the reference and the extension analyze equivalent inputs and scope.
- **Advisory correctness.** Compare with OSV-Scanner on the same supported scope and frozen advisory data. Inspect disagreements involving aliases, version boundaries, withdrawals, severity disagreements, and missing scores. Test rate limits, delayed responses, and corrupt snapshots without interpreting them as cleared findings.
- **Editor and privacy.** Test Windows, macOS, and Linux desktop builds, including multiple roots and theme and accessibility settings. Exercise unsaved edits, cancellation, branch changes, and undo. Inspect outgoing requests to verify package identity filtering and that offline mode makes no provider requests. Record support for remote and virtual workspaces only after verification.
- **Performance.** Measure cold versus cached time to the first useful hint, target selection latency, graph opening time, memory use, and cancel behavior on small and large projects. Record lockfile sizes, graph sizes, and the machine used. Publish measured values with the release.

### Software evaluation

Select commit-pinned npm repositories and real dependency changes outside the EMSE cohorts. Include direct upgrades, transitive paths that persist after one introducer is removed, and partial evidence. Compare task accuracy and time with a relevant existing workflow, such as a findings list plus `npm explain` in an installed reference project. Ask users to identify a direct introducer, verify whether a finding remained, and interpret incomplete evidence. Record misinterpretations and usability issues alongside performance. Use a separate validation exercise to show that the planner handles user supplied applications and reproduces the existing study comparison from retained inputs within its documented replay scope.

The software manuscript should cover motivation, architecture, functionality, illustrative workflows, correctness and usability evidence, limitations, and reuse. Release the source with an approved open source license, a documented README, support contact, `CITATION.cff`, tagged version, VSIX, and frozen evaluation inputs with redistribution rights. A versioned archive DOI is useful for citation. Use SoftwareX’s Original Software Publication template and code metadata table. Disclose the relationship to the existing EMSE research and identify the extension and its new evaluation as the contribution being submitted. [SoftwareX author template](https://legacyfileshare.elsevier.com/promis_misc/softwarex-osp-template.docx), [SoftwareX reviewer form](https://legacyfileshare.elsevier.com/promis_misc/softwarex-reviewer-form.pdf), [VS Code packaging guide](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)
