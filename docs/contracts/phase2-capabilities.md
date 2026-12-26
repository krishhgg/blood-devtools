# Phase 2 consumer capability matrix (Blood 0.0.23)

This document records the verified dependency and capability declarations for Phase 2 Blood packages against toolchain `0.0.23` (`refs/tags/v0.0.23`, commit `f3fc22cb0beab5bef698feaf274a7d472deb61af`).

All capability findings below were tested in disposable temporary workspaces outside this repository with `blood pkg add`, `blood pkg lock`, `blood check`, `blood test`, `blood test --engine vm`, and `blood lint`. Unit 2A does not add any `.Blood` dependencies or workspace grants to `workspace.blood` or `package.lock`. Each consuming unit adds its own dependencies when that unit lands.

## Summary of upstream Blood 0.0.23 packages

| Package | Upstream `caps` | Upstream direct `deps` | `allow_ffi` | Required workspace `grants` | Consuming unit |
| --- | --- | --- | --- | --- | --- |
| `proto` | `[]` | `[]` | `false` | None | `pkg/otlp` (Unit 2C) |
| `otel` | `[.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler]` | `http`, `proto` | `false` | `http`, `schedule`, `tls`, `tls.io` (see transition rule below) | `pkg/otlp` `test_deps` or dedicated host interop tests (Unit 2C) |
| `bsqlite` | `[.Clock, .Fs, .Stdio]` | `[]` | `false` | None | `pkg/store` (Unit 2B) |
| `http` | `[.Clock, .Fs, .Net, .Process, .Random, .Scheduler]` | `html`, `schedule`, `tls`, `tls.io` | `false` | `schedule`, `tls`, `tls.io` | `apps/bdev` (Unit 2E) |

Transitive capability declarations verified in upstream `0.0.23` manifests:

- `html`: `caps: []`
- `schedule`: `caps: [.Clock]`
- `tls`: `caps: [.Fs]`
- `tls.io`: `caps: [.Fs, .Net]` (depends on `tls`)

## Verified package declarations by unit

### Unit 2A: `pkg/store_api` (`bdev.store_api`)

`pkg/store_api` is pure and carries zero host-capability dependencies.

```blood
Package {
    name: "bdev.store_api"
    src: "."
    caps: []
    test_caps: []
    deps: [
        Dep { name: "bdev.contract", caps: [] }
        Dep { name: "bdev.redact", caps: [] }
        Dep { name: "bdev.linkage", caps: [] }
    ]
}
```

Workspace `grants` added in Unit 2A: none. `package.lock` changes in Unit 2A: none.

### Unit 2B: `pkg/store` (`bdev.store`)

`bsqlite` declares `caps: [.Clock, .Fs, .Stdio]`, `deps: []`, and `allow_ffi: false`. Narrowing the consumer package below `[.Clock, .Fs, .Stdio]` (for example `caps: [.Fs]`) fails `blood pkg lock` with `dependency 'bsqlite' requires capability '.Clock', which exceeds package '<name>' own caps ceiling`.

```blood
Package {
    name: "bdev.store"
    src: "."
    caps: [.Clock, .Fs, .Stdio]
    test_caps: [.Clock, .Fs, .Stdio]
    deps: [
        Dep { name: "bdev.contract", caps: [] }
        Dep { name: "bdev.redact", caps: [] }
        Dep { name: "bdev.linkage", caps: [] }
        Dep { name: "bdev.store_api", caps: [] }
        Dep { name: "bsqlite", source: .Blood, caps: [.Clock, .Fs, .Stdio] }
    ]
}
```

Workspace `grants` added in Unit 2B: none (`bsqlite` has no transitive dependencies). If `pkg/store` mints runtime `std.crypto.SipKey` values directly instead of accepting them from `apps/bdev`, add `.Random` to `pkg/store` `caps` and `test_caps` without widening `bsqlite`'s `Dep.caps`.

### Unit 2C: `pkg/otlp` (`bdev.otlp`)

Experimental verification confirmed two separate outcomes for `proto` and `otel`:

1. **`proto` works inside `caps: []` and `test_caps: []`.** A workspace member declaring `caps: []`, `test_caps: []`, and `Dep { name: "proto", source: .Blood, caps: [] }` passes `blood pkg lock`, `blood check`, `blood test` (classified `Pure`), `blood test --engine vm` (classified `Pure`), and `blood lint` (0 findings) with no workspace `grants`.
2. **`otel` blocks `caps: []` in `deps` and blocks `test_caps: []` in `test_deps`.**
   - Placing `otel` in `deps` of a `caps: []` package fails `blood pkg lock`: `dependency 'otel' requires capability '.Clock', which exceeds package '<name>' own caps ceiling`.
   - Placing `otel` in `test_deps` with `test_caps: []` fails `blood check`: `cannot grant 'otel' capabilities .Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler: exceed own caps/test_caps ceiling`.
   - Placing `otel` only in `test_deps` (with matching host `test_caps`) keeps production `pkg/otlp` at `caps: []`, and pure tests in `pkg/otlp` that do not invoke host services stay in tier `Pure`.

Recommended production manifest for `pkg/otlp` (pure decoders and normalizers):

```blood
Package {
    name: "bdev.otlp"
    src: "."
    caps: []
    test_caps: []
    deps: [
        Dep { name: "bdev.contract", caps: [] }
        Dep { name: "bdev.redact", caps: [] }
        Dep { name: "bdev.store_api", caps: [] }
        Dep { name: "proto", source: .Blood, caps: [] }
    ]
}
```

If Unit 2C runs OTLP round-trip interoperability tests against Blood's `otel` encoder inside `pkg/otlp`, add `otel` strictly under `test_deps` (or in a separate host-interop test package) and widen only `test_caps`:

```blood
    caps: []
    test_caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler]
    test_deps: [
        Dep { name: "otel", source: .Blood, caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler] }
    ]
```

### Unit 2E: `apps/bdev` (`bdev.app`)

`http` declares `caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler]`, `allow_ffi: false`, and transitive dependencies `html`, `schedule`, `tls`, and `tls.io`. `apps/bdev` also consumes `bdev.store`, which requires `.Stdio` alongside `.Clock` and `.Fs`, and needs `.Env` if it reads CLI environment configuration.

```blood
Package {
    name: "bdev.app"
    src: "."
    caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]
    test_caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]
    deps: [
        Dep { name: "bdev.contract", caps: [] }
        Dep { name: "bdev.redact", caps: [] }
        Dep { name: "bdev.linkage", caps: [] }
        Dep { name: "bdev.store_api", caps: [] }
        Dep { name: "bdev.store", caps: [.Clock, .Fs, .Stdio] }
        Dep { name: "bdev.otlp", caps: [] }
        Dep { name: "http", source: .Blood, caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }
    ]
}
```

## Workspace `grants` rules and Unit 2C to Unit 2E transition

Testing multi-member workspaces on Blood `0.0.23` exposed two strict rules enforced on `workspace.blood`:

1. **No duplicate transitive grant targets.** Naming the same transitive package twice in `grants` (for example both `via: ["http", "schedule"]` and `via: ["otel", "http", "schedule"]`) fails `blood pkg lock` and `blood check` with `'grants' names 'schedule' twice`.
2. **No `Grant` for a direct dependency.** If any workspace member declares `http` in `deps`, adding `Grant { via: ["otel", "http"], ... }` fails `blood pkg lock` with `` `http` exceeds its package.blood edge: a direct dependency's authority stays on its Dep edge, not a grant ``.

Use these exact workspace `grants` blocks depending on whether `apps/bdev` already depends on `http`:

1. **Unit 2C before Unit 2E (only if `otel` is in `test_deps` and `http` is not yet a direct `Dep`):**

```blood
Workspace {
    members: ["pkg/*"]
    toolchain: "0.0.23"
    grants: [
        Grant { via: ["otel", "http"], caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }
        Grant { via: ["otel", "http", "schedule"], caps: [.Clock] }
        Grant { via: ["otel", "http", "tls"], caps: [.Fs] }
        Grant { via: ["otel", "http", "tls.io"], caps: [.Fs, .Net] }
    ]
}
```

2. **Unit 2E onward (once `apps/bdev` depends directly on `http`, with or without `otel` in `test_deps`):**

```blood
Workspace {
    members: ["pkg/*", "apps/*"]
    toolchain: "0.0.23"
    grants: [
        Grant { via: ["http", "schedule"], caps: [.Clock] }
        Grant { via: ["http", "tls"], caps: [.Fs] }
        Grant { via: ["http", "tls.io"], caps: [.Fs, .Net] }
    ]
}
```

This combined three-grant configuration passed `blood pkg lock`, `blood check`, and `blood test` in a probe workspace containing `bsqlite`, `proto`, `otel` (in `test_deps`), and `http` (in `deps`) simultaneously.
