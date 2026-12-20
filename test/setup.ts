// Global test setup (vitest setupFiles — runs before every test file's
// modules are imported). TWO jobs, both about keeping the developer's real
// ~/.pi/agent untouched:
//
//  1. Point os.homedir() at a throwaway directory for the whole run. store.ts,
//     config.ts and tombstones.ts derive their default paths from homedir()
//     AT MODULE LOAD, and some tests go through code that uses those defaults
//     with no injected path — `/refine --commit` (refine.ts) and the turn_end
//     auto-export (durable.ts) export to the REAL layer layout. A plain
//     `npm test` therefore used to overwrite the developer's real
//     ~/.pi/agent/harness-state.md (observed with a probe home: running
//     test/integration.test.ts alone creates .pi/agent/harness-state.md).
//     USERPROFILE is what Windows reads, HOME what posix reads; both are set
//     here, before store.ts / config.ts load for any test file (tombstones.ts
//     loads first through the static import below and gets its path
//     overridden explicitly), so every default path lands under tmp.
//  2. Redirect the tombstone sidecar away from the real ~/.pi/agent so store
//     deletes during tests (which schedule best-effort flushes) never touch
//     the developer's actual state.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTombstonePath } from "../src/tombstones.js";

const fakeHome = mkdtempSync(join(tmpdir(), `pi-ch-home-test-${process.pid}-`));
process.env.USERPROFILE = fakeHome; // win32 os.homedir()
process.env.HOME = fakeHome; // posix os.homedir()

setTombstonePath(join(tmpdir(), `pi-ch-tombstones-test-${process.pid}.json`));
