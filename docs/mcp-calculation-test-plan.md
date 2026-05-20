# MCP Calculation Test Plan

The MCP servers are the source-of-truth calculation boundary for clients,
agents, and the web app. A regression here can propagate everywhere, so MCP
changes must be validated at both the core math layer and the JSON-RPC tool
layer.

## Scope

This plan covers:

- `panchang-mcp`
  - `calculate_panchang_snapshot`
  - `list_civil_day_segments`
  - `calculate_panchang_day`
  - `list_inauspicious_periods`
- `horoscope-mcp`
  - `calculate_south_indian_natal_chart`

The in-repo Rust cores remain the canonical implementation:

- `panchang-core` for time conversion, sidereal longitudes, angas, hora,
  day segments, Tamil calendar labels, and caution periods.
- `horoscope-core` for lagna, navagraha positions, panchang-at-birth, Tamil
  hints, and Vimshottari dasha-bhukti.

## Automated Gates

Every push and pull request already runs:

```bash
cd rust
cargo test --workspace
```

For MCP-specific changes, the named guardrail workflow also runs:

```bash
cd rust
cargo test -p panchang-core -p panchang-mcp -p horoscope-core -p horoscope-mcp
```

This is intentionally stricter than testing only the libraries. MCP adapters
must prove that the JSON-RPC `tools/call` response contains the expected
`result.structuredContent`, because that is what downstream clients consume.

## Required Test Layers

### 1. Core Math Unit and Smoke Tests

Purpose: catch pure calculation regressions before transport is involved.

Required checks:

- Dates and timezones convert to stable Julian day values.
- Sidereal Sun/Moon longitudes stay within accepted reference windows.
- Tithi, nakshatra, yoga, and karana indexes remain in valid ranges.
- Civil day intervals clip correctly to local day boundaries.
- Hora and inauspicious periods produce ordered, non-empty intervals.
- Lagna changes with sidereal time.
- Rahu and Ketu remain 180 degrees apart.
- Dasha nakshatra anchor matches Moon-at-birth nakshatra.

Current command:

```bash
cd rust
cargo test -p panchang-core -p horoscope-core
```

### 2. MCP JSON-RPC Boundary Tests

Purpose: catch adapter, schema, serialization, and structured-content
regressions.

Required checks:

- `tools/call` with a known-good request returns no JSON-RPC error.
- `result.structuredContent` is present and matches the Rust result contract.
- Unknown tool names return JSON-RPC error `-32602`.
- Auth behavior is tested separately where secrets are configured.

Current command:

```bash
cd rust
cargo test -p panchang-mcp -p horoscope-mcp
```

### 3. Reference Regression Cases

These cases should never change unless the underlying astronomical method is
intentionally changed and reviewed.

| Area | Input | Expected invariant |
| --- | --- | --- |
| Panchang snapshot | `2026-04-30T12:00:00`, `Asia/Kolkata`, Bengaluru, Lahiri/Meeus | Tithi `Chaturdashi`, nakshatra `Chitra`, Sun rashi `Mesha`, Moon rashi `Kanya`, JD `2461160.7708333335` |
| Panchang day | `2026-04-30`, `Asia/Kolkata`, Bengaluru, sunrise day, Lahiri/Meeus | Tamil month `Chithirai`, Tamil year `Parabhava`, 24 hora entries, 3 inauspicious periods, 1 Abhijit period |
| Horoscope natal chart | `1971-10-10T15:30:00`, `Asia/Kolkata`, Coimbatore, Lahiri/Meeus | Moon rashi `Mithuna`, lagna `Kumbam`, lagna longitude near `307.6215`, lagna nakshatra `Shatabhisha` pada `1` |
| Dasha/node invariants | Same Coimbatore chart | Starting mahadasha lord `rahu`; Moon nakshatra index equals dasha anchor; Ketu opposes Rahu within `0.02` degrees |

### 4. Manual Comparison Cases

Before changing astronomy formulas, compare against at least two trusted
panchang/horoscope references for:

- One India birth chart with known lagna/rasi.
- One western longitude chart to catch longitude sign mistakes.
- One daylight-saving ambiguous time, for example
  `2026-11-01T01:30:00 America/Los_Angeles`.
- One near-sunrise Panchang day.
- One old date and one future date around the supported range.

Record any accepted difference in a new test comment or fixture. Do not adjust
expected values silently.

## Change Policy

Any change touching these areas must run the MCP guardrail tests:

- `rust/crates/panchang-core/**`
- `rust/crates/panchang-mcp/**`
- `rust/crates/horoscope-core/**`
- `rust/crates/horoscope-mcp/**`
- `rust/crates/muhurta-engine/src/client.rs`
- `docs/mcp*.md`
- `docs/horoscope-mcp.md`

If a calculation test fails:

1. Confirm whether the failure is a real bug or an intentional method change.
2. If intentional, update the test case with the new reference source and
   explain the change in the commit message.
3. If not intentional, fix the core first, then verify the MCP boundary returns
   the corrected structured JSON.

## Release Gate

Do not deploy MCP calculation changes unless all of these pass:

```bash
cd rust
cargo test --workspace

cd ../web
npm ci
npm run build
```

For Azure deployment, the `platform` workflow must pass its `test` job before
any Container Apps deployment is allowed to run.
