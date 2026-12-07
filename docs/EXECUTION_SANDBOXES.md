# Execution Sandboxes, Virtual Machines & Human-Grade QA

> **Core question**: Should every agent workflow run in its own virtual machine?
> **Answer**: **No — isolation must match the workload.** Running read-only code review in a 2 GB VM wastes seconds and RAM; running multi-service backend CI/CD, full-stack browser QA, or untrusted test suites directly on your host OS leaks secrets, causes port collisions, and breaks focus/cookies.

Headrace defines **six workload-matched isolation tiers** behind one unified `SandboxDriver` contract, plus a **Human-Grade QA Evidence Pack** so autonomous agents can test software with the same thoroughness as a senior QA engineer.

---

## 1. The Six Isolation Tiers

| Tier | Runtime Substrate | Typical Cold / Warm Start | Network Policy | Credentials Inside Sandbox | Ideal Workloads |
|---|---|---|---|---|---|
| **Tier 0: Worktree** | Isolated `git worktree` + scrubbed env + private temporary `$HOME`. **v0.2 applies no OS sandbox**: commands run as the host user with full filesystem read/write and network, so use Tier 0 only for trusted commands | `< 50 ms` | Host network (unrestricted in v0.2) | Env-scrubbed only; host files remain readable by absolute path | Architecture planning, repo indexing, read-only adversarial code review, doc authoring |
| **Tier 1: Rootless Container** | Docker / Podman / Colima OCI (`--network=none`, `--read-only`, `--cap-drop=ALL`, `no-new-privileges`, UID `65534`, PID/RAM cgroup limits) | `200–800 ms` | None (or explicit allowlist) | None | Unit tests, linters, typechecks, compilers, held-out grading assertions |
| **Tier 2: Ephemeral MicroVM** | Firecracker / Cloud Hypervisor / Kata (Linux) or Apple Virtualization (`vz` / Lima / OrbStack) with copy-on-write snapshot restore | `150 ms` (snap) / `1.5 s` (cold) | Private virtual bridge + optional NAT allowlist | None (talks to Auth Broker over vsock/Unix socket) | **Backend CI/CD runs**, ephemeral Postgres/Redis/Kafka stacks, Docker-in-Docker, DB migrations, **SIGKILL / chaos / crash-recovery testing** |
| **Tier 3: Headed Browser & Desktop QA VM** | Isolated Linux VM/container with Xvfb/Wayland + Chromium/Firefox/WebKit + Playwright/CDP + MITM HAR recorder + VNC/WebRTC stream | `1–3 s` | Private bridge to SUT + optional staged external allowlist | Ephemeral test-user personas only (never operator creds) | **Human-grade Web E2E QA**, multi-persona auth/RLS verification, checkout/webhook return flows, WCAG a11y, visual regression, desktop computer-use |
| **Tier 4: Mobile Device Pool** | **iOS**: Warm cloned `xcrun simctl` Simulator pools on Apple Silicon macOS workers (or Tart macOS VMs, mindful of Apple's 2-VM-per-host EULA limit). **Android**: KVM/HVF-accelerated AVD emulator containers + ADB | `3–15 s` (warm pool) | Host-routed loopback / staged backend proxy | Sandbox StoreKit / Play Billing test accounts only | **Native iOS / Android / Expo / Flutter QA**: Maestro/XCTest/ADB flows, Dynamic Type & dark-mode sweeps, IAP/subscription restore, deep links, offline mode, store preflight |
| **Tier 5: Creative & GPU Media Worker** | Dedicated Metal (Apple Silicon) or CUDA (Linux) worker container/VM with FFmpeg, Blender, Manim, Godot headless, audio loudness analyzers (`ebur128`) | `1–5 s` | Scoped asset/TTS API proxy with hard credit budgets | Never raw keys (brokered TTS/media credit gateway) | **End-to-end automated video/audio/game pipelines**, deterministic rendering, frame-by-frame multimodal sensory QA, publishing preflight |

---

## 2. Why Backend CI/CD and Mobile QA Need Fundamentally Different Infrastructure

### Backend CI/CD Runs (Tier 2 MicroVM)
Backend services need **kernel-level isolation and deterministic teardown**, not a display server:
- **Zero Port Collisions**: 10 parallel agents can each spin up Postgres on `:5432`, Redis on `:6379`, and the API server on `:8000` inside their own MicroVM network namespace.
- **Real Chaos & Crash Recovery**: Agents can run witnessed `SIGKILL` mid-transaction, inject packet loss / latency via `tc netem`, fill tmpfs to test disk-full behavior, advance virtual clocks for billing/cron renewals, and verify idempotency ledgers recover cleanly.
- **Snapshot Cloning**: Pre-bake a base MicroVM image with language toolchains, Postgres schema, and dependency caches; fork per-task in ~200 ms via CoW overlays.

### Browser / Full-Stack Human-Grade QA (Tier 3 Browser VM)
A human QA engineer doesn't just check `expect(res.status).toBe(200)`. Tier 3 gives agents full sensory inspection:
- **Multi-Persona Concurrent Contexts**: Simultaneously open `admin`, `member`, and `unauthenticated` browser contexts to prove RBAC/RLS isolation, real-time WebSocket updates, and session invalidation across tabs.
- **Zero Host Interference**: Running headed browsers inside an isolated virtual display means 8 parallel QA workers never hijack your cursor, share cookies, or collide on localStorage.
- **Network & Failure Simulation**: Built-in controls to throttle to slow 3G, cut connectivity mid-form-submit, replay duplicate webhooks, or inject 500s on downstream APIs.

### Mobile App Testing (Tier 4 Mobile Device Pool)
Mobile QA has unique OS and hardware realities:
- **iOS cannot run on Linux Firecracker.** Apple's macOS virtualization EULA also caps a single physical Mac to **2 concurrent macOS VMs**. Therefore, Headrace recommends **warm cloned `xcrun simctl` Simulator pools inside a dedicated macOS worker** (4–8+ concurrent headless/streamed iOS simulators per Apple Silicon Mac Studio/Mini), reserving Tart macOS VMs only when Xcode/OS-level mutation is required.
- **Android runs cleanly at scale on Linux KVM** using hardware-accelerated AVD emulator containers driven via `adb` and Maestro/UIAutomator.
- **Mobile-Specific QA Primitives**:
  - Accessibility font-scaling matrix (Default, Large, AX3/AX5 Dynamic Type) to catch clipped buttons and truncated labels.
  - Local StoreKit Configuration & Play Billing sandbox test matrices (trial start, upgrade, cancel, expire, restore purchases across cold app restarts).
  - Orientation, safe-area/notch, dark/light mode, airplane-mode offline resilience, deep-link routing, and App Store / Play Store metadata & screenshot preflight.

---

## 3. The Human-Grade QA Evidence Pack

Every Tier 3–5 QA run emits an immutable, SHA-256-indexed **QA Evidence Pack** stored under `$HEADRACE_HOME/artifacts/<run-id>/`:

```text
artifacts/<run-id>/
├── manifest.json          # Commit SHA, sandbox tier, environment fingerprint, pass/fail verdict
├── recording.mp4          # Continuous video of the full user journey
├── storyboard.png         # Keyframe grid at every interaction & state transition
├── trace.zip              # Playwright / CDP trace (DOM snapshots + timeline)
├── network.har            # Complete HTTP/WS log (auto-flags unexpected 4xx/5xx/CORS)
├── console.ndjson         # Browser/device stdout, stderr, uncaught exceptions, React hydration warnings
├── a11y-report.json       # Axe / WCAG contrast, landmark, focus-order, tap-target audit
├── visual-diffs/          # Perceptual diff overlays (SSIM / pHash) vs golden baselines
└── sensory-review.json    # Multimodal LLM verification against visual/audio/UX criteria
```

### Anti-Reward-Hacking (Held-Out Verification)
Implementer agents are **untrusted producers**:
1. The implementer edits code in its worktree and submits a candidate commit SHA.
2. Verification runs in a **separate, clean sandbox** checking out that exact commit SHA.
3. Protected paths (acceptance tests, QA flows, metric definitions, harness configs) are verified by git blob hash; **held-out checks** are mounted read-only at verification time and never exist inside the implementer's checkout.
4. A run cannot self-certify by printing `"passed": true`; only the controller-executed sandbox receipt advances task state.

---

## 4. Interactive Human Takeover

When an agent reaches an intentional human boundary — 2FA/SSO login, CAPTCHA, live payment checkout, App Store submission, or production deploy approval — the sandbox **pauses without tearing down**:
- Exposes a local live-view stream (VNC/WebRTC for Tier 3, mirrored device screen for Tier 4) plus a concise **Needs Human** brief (exact step, commit SHA, and why it paused).
- Once the operator completes the step or approves the exact SHA, the agent resumes from the live state.
