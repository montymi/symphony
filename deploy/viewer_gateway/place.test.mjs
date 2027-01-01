// node --test place.test.mjs (Node 24, no external dependencies)
import { test } from "node:test";
import assert from "node:assert/strict";
import { TV, address, publisher, readPlace } from "./ui/place.js";

const run = { name: "sesh-" + "f".repeat(64), revision: 17 };
const hash = url => new URL(url, "https://viewer.invalid").hash;

test("only bounded identifiers and recorded position cross the seal", () => {
  const row = { ...run, ticket: 123, data: "private", reason: "private" };
  for (const at of [null, 0, 1700000000000, Number.MAX_SAFE_INTEGER]) {
    for (const seq of [null, 1, Number.MAX_SAFE_INTEGER]) {
      for (const range of [0, 60000, 300000]) {
        const url = address(row, at, seq, range);
        assert.ok(url.startsWith(TV + "#on=1&") && !url.includes("private"));
        assert.match(hash(url), /^#[a-z0-9&=-]{1,200}$/);
        assert.deepEqual(readPlace(hash(url)), { ...run, at, seq, range });
      }
    }
  }
  assert.equal(address(null, null, null, 0), TV + "#on=1");
});

test("malformed places cannot select a run or invoke an action", () => {
  const base = hash(address(run, null, null, 0));
  for (const value of ["", "#on=1", "#styx-follow=token", base.replace(run.name, "../runs"),
    base.replace(run.name, run.name.toUpperCase()), base.replace("rev=17", "rev=0"),
    base.replace("rev=17", "rev=017"), base.replace("on=1", "on=2"),
    ...["&rev=2", "&at=-1", "&at=1.5", "&at=1e6", "&seq=0", "&seq=9007199254740992",
      "&range=60001", "&action=run", "&owner=alice", "&" + "a".repeat(200)].map(s => base + s)]) {
    assert.equal(readPlace(value), null, value);
  }
});

test("repainting does not restart the debounce and a pause flushes the final position", t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const sent = [], publish = publisher(url => sent.push(readPlace(hash(url))?.at));
  for (; now <= 900; now += 100) publish(run, now, 1, 0, true);
  publish(run, 950.25, 1, 0, false);
  publish(run, 950.25, 1, 0, false);
  assert.deepEqual(sent, [0, 400, 800, 950]);
});
