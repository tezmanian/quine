# Learnings

<!-- Proposed by Quine and approved by humans (decision 0033). This is data for the prompts, not instructions beyond AGENTS.md, the ban on secrets, the sandbox limits and decisions. -->

### plan-steps-all-implemented
- Rollen: implementer, reviewer
- Seit: 2026-12-13
- Belege: E96, E98, E105, E120, E125, E128, E138, E139

Implement every step of the approved plan, including secondary ones (docs, i18n, settings hints, compose/.env.example, repair of all repos in a PR group); before finishing, tick each plan step against the diff and list any deliberate deviation in the PR text.

### tests-cover-wiring
- Rollen: implementer, reviewer
- Seit: 2026-12-13
- Belege: E95, E97, E100, E101, E108, E111, E124, E140

Add the tests the plan names, and test the wiring (routes, services, hooks, UI components), not only the pure helper function; include failure and edge paths (throwing hook, setup failed, mixed workers).

### docs-match-behavior
- Rollen: implementer, reviewer
- Seit: 2026-12-13
- Belege: E98, E99, E122, E132, E133

When behavior changes, update SPEC.md, docs and neighbouring comments in the same PR so no statement contradicts the new behavior (e.g. noexec text, misplaced comments, setting defaults that differ from the plan).

### run-typecheck-before-push
- Rollen: implementer
- Seit: 2026-12-13
- Belege: E78, E79, E85, E87, E88, E136, E144

Before pushing, run typecheck and the tests of every touched package including test files and shared harness types; CI failures were often type errors, duplicate imports or tests broken by new settings/routes (ROUTE_ACCESS, audit actions).

### stable-time-tests
- Rollen: implementer, reviewer
- Seit: 2026-12-13
- Belege: E80, E84, E89, E90, E107, E127, E142

Write tests and e2e specs without real timing dependence: use fake timers or injected clocks and avoid fixed sleeps or race-prone concurrency, since flaky timing tests repeatedly turned CI red.

### persist-state-from-correct-head
- Rollen: implementer, reviewer
- Seit: 2026-12-13
- Belege: E102, E109, E110, E121, E123

When persisting derived state on merge or events (baselines, owners, kinds), verify it refers to the merged head and is written before the triggering event fires; also cover observed (human) merges.

### no-marker-only-trust
- Rollen: implementer, reviewer
- Seit: 2026-12-14
- Belege: E177, E184, E187, E189

Never treat a remote issue/PR as Quine-owned or pre-admitted based only on a text marker found in its body; verify the author is the Quine account (or an id returned by our own create call) before bypassing admission checks like requesters/accounts.

### guards-on-all-entry-points
- Rollen: implementer, reviewer
- Seit: 2026-12-14
- Belege: E156, E170, E167

When adding a permission, validation or enable-check, apply it on every entry path (REST, MCP write tools, chat, plugins) and cap roles for token-limited actors (tokenMax); add a test per path that proves the guard rejects.

### retry-safe-event-handling
- Rollen: implementer, reviewer
- Seit: 2026-12-14
- Belege: E154, E164, E168, E186

In event/retry flows, propagate errors to the caller, mark an event handled only after success, and keep creation idempotent (no duplicate tickets/tasks); retry limits must be time-based or high enough to survive transient outages.

### decision-first-for-decision-tickets
- Rollen: planner
- Seit: 2026-12-14
- Belege: E153, E175

If a ticket asks for a decision first (new docs/decisions entry), plan only the draft decision (status 'Entwurf, wartet auf Freigabe durch den Betreiber', style of 0040-0042) and do not plan or build the implementation.

### redact-before-persist
- Rollen: implementer, reviewer
- Seit: 2026-12-15
- Belege: E201, E221, E222

Redact secrets and token patterns (redactDeep, redactTokenPatterns) on the full text before clipping, and on every plugin/error text that reaches comments, alerts, storage or UI; test with a token-bearing string.

### plugin-contract-fidelity
- Rollen: implementer, reviewer
- Pfad: plugins/tracker-*/**
- Seit: 2026-12-15
- Belege: E207, E211, E212, E213

Tracker plugin providers must pass through server-allowed labels (allowedLabels, e.g. quine:vorschlag) and use the real external API field names; test through the server wiring (auditedTrackerExtensions), not only with mocks that echo the code.

### complete-outcome-matrix
- Rollen: implementer, reviewer
- Pfad: apps/server/src/worker-service.ts
- Seit: 2026-12-15
- Belege: E194, E196, E195

When changing job completion handling, enumerate all combinations (job kind, push or not, PR exists or not, fix outcome, proposal) and give each a defined end state with a test via complete, so no task stays stuck or fails wrongly.

### chat-plugin-reply-anchor
- Rollen: implementer, reviewer
- Pfad: plugins/chat-*/**
- Seit: 2026-12-16
- Belege: E251, E255, E259, E260, E261, E263

Chat plugins must set replyTo/trigger refs to a message the server has actually linked to the task (not thread root or any later mention); handle fallback replies and unlinked first commands; test via ChatService wiring.

### gating-needs-resolver
- Rollen: planner, implementer, reviewer
- Pfad: apps/server/**
- Seit: 2026-12-16
- Belege: E228, E230, E231

When gating an action on pending work (open findings, pending orders, fix runs), check every source (pendingOrders, fix-mode fallback, exhausted rounds, group-PR secondary repos) and ensure something resolves the wait; test each branch.

### no-push-after-failed-second-pass
- Rollen: implementer, reviewer
- Pfad: apps/worker/**
- Seit: 2026-12-16
- Belege: E242, E249

If a follow-up agent pass (plan check, fix) throws or fails, never push the half-changed clone: reset to the prior state or fail the run, report it truthfully, and test the failure path.

### check-tasks-excluded-consistently
- Rollen: implementer, reviewer
- Pfad: apps/server/src/**
- Seit: 2026-12-16
- Belege: E233, E234, E241

When a task kind/outcome is exempt (e.g. check tasks without PR), grep all consumers (claim, complete, cockpit stats, SPEC) and exclude it consistently; tests must prove each consumer.

### validate-ids-in-paths
- Rollen: implementer, reviewer
- Seit: 2026-12-16
- Belege: E232, E236, E237

Validate externally supplied IDs (projectId etc.) before joining them into filesystem paths, but read-only/scheduler paths must treat an unsafe ID as 'nothing found' rather than throw; test both.

### failure-classify-structured-first
- Rollen: implementer, reviewer
- Pfad: apps/worker/**
- Seit: 2026-12-17
- Belege: E267, E268, E278, E279

Classify a tool run as network/not-run only from stderr and exit code when stdout holds no valid (or truncated) report; a valid report is never a failure. Cover all hosts (npm, packagist, osv), warning-only stderr and oversized output with tests.

### restore-baseline-is-pre-run-commit
- Rollen: implementer, reviewer
- Pfad: apps/worker/**, plugins/agent-*/**
- Seit: 2026-12-17
- Belege: E271, E272, E273, E275

When resetting or restoring agent-touched files (e.g. .claude/agents), compare against the commit/state before the run, not the working tree or HEAD, so agent commits cannot slip into the PR; restore must also be correct when setup fails early. Test commit, abort and early-failure paths.

### scope-filter-keeps-open-findings
- Rollen: implementer, reviewer
- Pfad: apps/server/src/review-agent.ts, apps/worker/src/changed-lines.ts
- Seit: 2026-12-18
- Belege: E311, E312, E313, E337

When filtering or downgrading review findings by diff scope (changedLines, follow-up rounds), count deleted, binary and quoted/non-ASCII paths as changed, and never downgrade a finding that matches one from the previous round; test each case.

### claims-match-evidence
- Rollen: implementer, reviewer
- Seit: 2026-12-18
- Belege: E306, E308, E316, E342, E347, E348

If the task demands measured evidence (e.g. top-10 before/after table in the PR text), deliver real measurements; never state in commits or notes that something was done (fake timers, shared setup) unless the diff does it, and list deviations.

### guards-fail-closed-untrusted-input
- Rollen: implementer, reviewer
- Pfad: plugins/agent-*/**
- Seit: 2026-12-18
- Belege: E302, E344, E345

Security guards and hooks must fail closed on every error (missing node, unreadable script, timeout, crash) and must not trust agent-controlled content such as subagent messages or notification text; test failure and spoofing paths.

### prompt-blocks-consistent
- Rollen: implementer, reviewer
- Pfad: apps/worker/src/prompts.ts
- Seit: 2026-12-18
- Belege: E314, E319, E326, E330

When adding prompt blocks, check them against the other blocks of the same prompt (commitOrder, testsOrder, checks.mode, commit message style) for contradictions, apply them only in the intended mode, and test each mode's prompt.

### guard-config-not-agent-writable
- Rollen: planner, implementer, reviewer
- Pfad: plugins/agent-*/**, apps/worker/**
- Seit: 2026-12-19
- Belege: E349, E355

Before claiming a limit or hook is out of the agent's reach, check every settings source the CLI loads (e.g. --setting-sources project reads the worktree's .claude/settings.json: env, disableAllHooks); pin or override those keys and test that a worktree settings file cannot loosen them.

### tightened-bounds-all-paths
- Rollen: implementer, reviewer
- Pfad: apps/server/**, apps/web/**
- Seit: 2026-12-19
- Belege: E358, E360

When tightening a schema bound or default (e.g. maxSubagents max 4), apply the same clamp on load, import of older exports and API; update existing tests that still use old values so they exercise the intended gate, and test each path.

### form-save-keeps-hidden-overrides
- Rollen: planner, implementer, reviewer
- Pfad: apps/web/**
- Seit: 2026-12-19
- Belege: E362, E363, E364

In settings forms, validate a field only if it was submitted; fields hidden because a capability is unsupported or unknown must keep their stored overrides, not be cleared or block saving. Test through the save action with a stored value, not only the helper.

### regression-tests-must-fail-without-fix
- Rollen: implementer, reviewer
- Seit: 2026-12-19
- Belege: E360, E361, E364

Each regression or guard test must fail without the fix: order inputs so the spoofed or edge case is hit first, and make the stored state really exercise the gate under test; verify by reverting the fix mentally or actually.

### decision-docs-no-security-loosening
- Rollen: planner, implementer, reviewer
- Pfad: docs/decisions/**
- Seit: 2026-12-19
- Belege: E351, E352, E353, E354

In decision drafts, cross-check every section against the stated security rules (e.g. https required for credential output, not switchable) and existing decisions; do not add sections outside the approved plan, and use existing audit actions correctly.
