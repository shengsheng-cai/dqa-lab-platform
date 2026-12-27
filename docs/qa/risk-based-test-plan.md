# DQA Lab Platform — Risk-Based Test Plan

English · [繁體中文](risk-based-test-plan.zh-TW.md)

| Field | Value |
|---|---|
| **Plan type** | Release-baseline regression plan |
| **Target** | Simulated-device Demo on `main` |
| **Related strategy** | [Test Strategy](test-strategy.md) |

## 1. Objective

Allocate test effort according to business and engineering risk. The plan gives
priority to failures that can create unauthorized changes, start a test on an
unavailable device, or split one workflow into contradictory schedule, device,
execution, and fixture states.

## 2. Rating method

- **Impact:** High = authorization, safety rule, or persistent data integrity;
  Medium = workflow failure or misleading state with a workaround; Low =
  localized presentation issue.
- **Likelihood:** based on reachable branches, asynchronous behavior, shared
  state, and prior defects.
- **Priority:** P0 must pass first, P1 follows, P2 completes the release
  confidence set.

## 3. Risk register and planned coverage

| ID | Failure mode | Impact | Likelihood | Priority | Automated evidence | Residual risk |
|---|---|---:|---:|---:|---|---|
| **R-01** | Guest reaches an admin-only interface or performs an admin write | High | Medium | P0 | `test_guest_authorization.py`, `test_blocked_period_audit.py`, `test_auth_guest_hint.py`, `test_login_rate_limit.py`, `test_ws_auth.py`, `guest-readonly.spec.js`, `guest-token-uses.spec.js` | New pages or routes could omit a frontend or backend guard; route enumeration and role-switch E2E are the regression net |
| **R-02** | Test starts while device is busy or in maintenance | High | Medium | P0 | `test_schedule_start_consistency.py`, `maintenance-block.spec.js` | Real hardware interlock is out of scope |
| **R-03** | Device, schedule, SOP execution, fixture, audit, or cache states diverge | High | High | P0 | `test_device_state.py`, `test_schedule_start_consistency.py`, `test_blocked_period_audit.py`, `test_linkage.py`, `test_schedules_complete.py`, `test_simulator_schedule.py`, `test_execution_records.py`, `test_failed_commit.py`, `test_pause_restart.py`, `test_device_steps.py`, `test_state_walk.py`, `schedule-flow.spec.js`, `schedule-closed-elsewhere.spec.js`, `device-steps-manual.spec.js` | Process interruption outside tested transaction boundaries |
| **R-04** | UI shows stale or misleading state, or a successful write does not persist the value the operator submitted | Medium | High | P1 | `schedule-flow.spec.js`, `fixture-loan.spec.js`, `stocktake-scope.spec.js`, `schedule-start-readiness.spec.js`, `fixture-keeper.spec.js`, `modal-layout.spec.js`, `login-required-fields.spec.js`, `login-failures.spec.js`, `session-switch.spec.js`, `list-load-errors.spec.js`, `maintenance-date-fields.spec.js`, `mobile-notice.spec.js`, `fixture-table-width.spec.js`, `fixture-import-file.spec.js`, `users-page-feedback.spec.js`, `maintenance-block.spec.js`, `blocked-period-feedback.spec.js`, `top-bar-counts.spec.js`, `connection-lost.spec.js`, `calibration-failed.spec.js`, `maintenance-device-switch.spec.js`, `maintenance-edit-after-save.spec.js`, `maintenance-lost-response.spec.js`, `maintenance-input-guards.spec.js`, `schedule-preview-order.spec.js`, `ai-disabled.spec.js`, `test_maintenance.py`, `test_calibration_status_labels.py`, `test_auth.py`, `test_login_rate_limit.py`, `test_observability.py`, `test_fixtures_api.py`, `test_fixture_excel.py`, `test_simulator_schedule.py`, `test_sim_phase_labels.py`, `test_runtime_info.py`, `client/src/__tests__/setpoints.test.js`, `client/src/__tests__/fixtureStatus.test.js`, `client/src/__tests__/markdownLine.test.js`, `client/src/__tests__/loadError.test.js`, `client/src/__tests__/deviceScheduleNote.test.js`, `client/src/__tests__/simPhaseLabel.test.js`, `client/src/__tests__/calibration.test.js` | A transient refresh/network failure can still require manual retry; optional-field semantics need an explicit regression whenever a new nullable field is added |
| **R-05** | Overlap, delayed start, confirmed-time edit, restart, or bad input leaves schedules stuck or starts the wrong job | High | Medium | P1 | `test_schedule_conflict.py`, `test_schedules_slot.py`, `test_simulator_schedule.py`, `test_schedule_start_consistency.py` (including exact date-job replacement), `test_schedules_complete.py` (device availability while returning to ambient), `test_utils.py`, `test_execution_records.py`, `test_datetime_normalization.py`, `schedule-start-readiness.spec.js` | Long-running clock drift and production scheduler load are not exercised |
| **R-06** | Fixture stock becomes negative, over-committed by schedule reservations, double-returned, double-added by purchase arrival, added to, counted against, loaned from, reserved on or purchased for a deleted fixture, overwritten by correcting an old stocktake, half-saved by a failed stocktake, left unchanged because a filter hid the edited stocktake row, zeroed by a quantity left blank, changed through a corrected or deleted stocktake with no recorded reason, permanently reserved, or linked to the wrong schedule | High | Medium | P1 | `test_fixture_lifecycle.py`, `test_fixtures_api.py`, `test_fixture_excel.py`, `test_purchase_orders.py`, `test_linkage.py`, `fixture-loan.spec.js`, `stocktake-atomic.spec.js`, `stocktake-filter.spec.js`, `stocktake-reason.spec.js`, `fixture-blank-quantity.spec.js`, `stocktake-scope.spec.js`, `client/src/__tests__/validation.test.js`, `client/src/__tests__/stocktakeCorrection.test.js`, `client/src/__tests__/timezone.test.js` | Concurrent multi-user borrowing is not load-tested |
| **R-07** | An external service or report fails a core operation, or a report is produced but silently incomplete, internally inconsistent, or identifying the wrong subject | Medium | Medium | P2 | `test_line_resilience.py` (including the push recipient and message text), `test_line_webhook_signature.py` (the inbound webhook's HMAC signature), `test_reports_degradation.py` (degradation, the summary/uncertainty-analysis consistency contract, the test-item identification contract, per-segment statistics for dual-temperature cycles, and a single source for CSV and PDF fields), `test_uncertainty.py`, `test_ai_observability.py`, `test_execution_records.py` (the record the backend saves when a test ends), `tests/e2e/specs/execution-record.spec.js` | Live provider behavior and quota changes are excluded |
| **R-08** | AI recommendation cannot be safely applied, or guest reaches a dead-end write flow | Medium | Medium | P2 | `test_rag.py`, `ai-apply-schedule.spec.js`, `guest-readonly.spec.js` | Semantic answer quality is not exhaustively scored |
| **R-09** | A session credential ends up somewhere it can be replayed from — a URL, an access log, or any record kept after the request | High | Medium | P1 | `test_ws_auth.py`, `ws-auth.spec.js` | Covers the credentials this application controls; what a deployment platform's proxy or log pipeline records on its own is outside what the suite can observe |
| **R-10** | Core background work stops while the service still claims to be healthy | Medium | Low | P2 | `test_health.py` | Covers whether the probe tells the truth; the simulator's main loop still has no outer guard, and whether the deployment wires up monitoring is out of scope |
| **R-11** | Deleting a row leaves other rows pointing at data that no longer exists, because the declared relationships are not enforced | Medium | Medium | P2 | `test_foreign_key_enforcement.py`, `test_schema_migrations.py` | Covers what the schema declares and what the database does with it; a database that already contains orphans is refused by the migration rather than repaired, which stays a human decision |
| **R-12** | An irreversible operator action fires on a single click, destroying work that is already in flight | Medium | Medium | P1 | `tests/e2e/specs/delete-confirm-identity.spec.js`, `tests/e2e/specs/device-stop-confirm.spec.js`, `tests/e2e/specs/emergency-screen.spec.js`, `tests/e2e/specs/fixture-loan.spec.js`, `tests/e2e/specs/maintenance-block.spec.js`, `tests/e2e/specs/purchase-arrival-confirm.spec.js`, `tests/e2e/specs/users-page-feedback.spec.js`, `tests/e2e/specs/row-action-hit-area.spec.js`, `backend/tests/test_user_management.py` | Administrators cannot disable, delete, or change the role of their own account. Every irreversible delete asks first, and the dialog names the record it is about to act on; the delete button on a row is also no longer the small one crowded against the ordinary actions. The inline quick-stocktake field still acts on one click — a deliberate shortcut — but it now names the numbers it changed (on hand X → counted Y) and rejects invalid input with a reason |
| **R-13** | A main entry point is reachable only with a mouse, so a keyboard or assistive-technology user cannot complete the flow at all — and nothing about the screen reveals it | Medium | Medium | P2 | `keyboard-navigation.spec.js`; `client/eslint.config.js` (`no-restricted-syntax` rejects new mouse handlers on non-interactive tags) | Lint sees syntax only; that a row really contains a working keyboard entry point is held by the E2E spec, one entry point per test. Dialog focus and Esc are now held by the same spec across four cases (plain open/close, one dialog replacing another, a dialog stacked on a dialog, an autofocused field). There is no focus trap: Tab still reaches the page behind an open dialog, which is a deliberate trade-off rather than an untested gap |
| **R-14** | Brute-force protection is defeated by the deployment rather than by the code: the lockout counts per source address, and a platform proxy the server does not trust collapses every visitor onto one counter, so five failed logins from any source stop everyone from logging in that way for ten minutes | Medium | Medium | P1 | `test_deploy_config.py`, `test_login_rate_limit.py` | The tests pin the counting behaviour and check what the start command's trust value would actually do, not how it is spelled; whether the platform's proxy stays inside that network is outside what they can observe, and a move would silently return every visitor to one shared counter. That the proxy does sit inside it, and appends to the forwarded header rather than passing a caller's through, was confirmed by probing the deployed Space on 2026-09-08; the probe is worth repeating after any platform change |
| **R-15** | Text is too faint to read against the dark theme, so a label, a status, or an empty-state message is effectively missing — and nothing fails, because the screen only looks a little pale | Medium | Medium | P2 | `client/src/__tests__/themeContrast.test.js`; `client/eslint.config.js` (`no-restricted-syntax` rejects the two known-faint greys written as a literal `color` or `fill`) | The test holds the theme's text tokens to 4.5:1 on every neutral surface; the lint rule only knows the two greys that were removed, so a new hard-coded dark grey would pass both. Text on coloured badges is not checked, and disabled controls stay dim on purpose (WCAG exempts them) |

## 4. Execution order

### P0 — release blockers

1. Guest authorization route net and API rejection.
2. Maintenance/busy-device start guards.
3. Start success and start-failure rollback across device, execution, schedule,
   fixture, and audit state.

### P1 — core workflow integrity

1. Schedule overlap, automatic assignment, delayed start, retry, rescheduled
   date-job replacement, and completion.
2. Fixture reserve → loan → return lifecycle, including invalid quantities and
   repeated actions.
3. Browser schedule confirmation, visible status and device-readiness reconciliation,
   fixture-keeper consistency, and maintenance partial-update semantics.
4. Login failure lockout: the block itself, its refusal of a correct password
   while it lasts, the reset on success and on nothing else, sessions already
   logged in staying usable, separate counts for administrator and guest logins,
   simultaneous administrator attempts staying within the limit,
   and the deployment setting the counter's key depends on.

### P2 — resilience and supporting flows

1. LINE, report, AI timeout, and degraded-provider behavior.
2. AI recommendation → schedule application.
3. Smoke and test-environment self-checks.

## 5. Test design

- Use boundary values for time-window edges, quantity `0`/negative values, and
  state transitions.
- Inject DB/external-service failures at the point where partial writes would
  create inconsistent state.
- Cancel async callers while worker-thread transactions are in flight, then
  assert DB/cache convergence.
- Assert both the HTTP result and authoritative database/device state.
- For cross-module workflows, assert every affected entity rather than only the
  initiating API response.
- Keep E2E selectors user-visible and reset the backend for every spec file.
- Do not use retries to hide nondeterministic tests.

## 6. Entry criteria

- The affected risk ID and expected invariant are identified.
- Required seed data and failure controls are deterministic.
- Unit/integration tests cannot reach the development database.
- Live LINE and Gemini calls are disabled or intercepted.

## 7. Exit criteria

- All P0 tests pass.
- P1 tests relevant to the change pass.
- P2 failures are either fixed or explicitly accepted with no impact on P0/P1
  invariants.
- No open Critical/High defect remains in the Demo path.
- Selected defect case studies are linked from [traceability](traceability.md);
  other fixes remain traceable through commits and regression tests.

## 8. Known gaps

- No real chamber or protocol testing is claimed.
- There is no phone layout; narrow screens get a notice recommending a computer.
- Performance, browser matrix, accessibility, and security penetration testing
  require separate plans if they become release goals.
