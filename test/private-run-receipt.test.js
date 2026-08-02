"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  assertPrivateDirectory,
  ensurePrivateRunDirectory,
  validateReceipt,
  writePrivateRunReceipt,
} = require("../lib/private-run-receipt");

const FINISHED_AT = "2026-07-21T09:00:00.000Z";

function privateFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "private-run-receipt-"));
  fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function receipt(overrides = {}) {
  return { finishedAt: FINISHED_AT, exitCode: 0, signal: "", ...overrides };
}

function tempResidue(directory) {
  return fs.readdirSync(directory).filter((name) => name.endsWith(".tmp"));
}

test("creates a private topic directory and a durable owner-only receipt", (t) => {
  const root = privateFixture(t);
  const directory = ensurePrivateRunDirectory(root, "-1001234567890_68060");
  const file = path.join(directory, "job.status.json");

  writePrivateRunReceipt(file, receipt());

  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), receipt());
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(file).uid, process.getuid());
  assert.equal(fs.statSync(file).gid, process.getgid());
  assert.deepEqual(tempResidue(directory), []);
});

test("rejects contradictory and out-of-range process outcomes", () => {
  assert.throws(
    () => validateReceipt(receipt({ signal: "TERM" })),
    /cannot carry a signal/,
  );
  assert.throws(() => validateReceipt(receipt({ exitCode: 256 })), /exit code/);
  assert.throws(
    () => validateReceipt(receipt({ signal: "not valid" })),
    /signal/,
  );
  assert.throws(
    () => validateReceipt(receipt({ finishedAt: "2026-02-30T09:00:00.000Z" })),
    /timestamp/,
  );
});

test("rejects a symlink destination without touching its target", (t) => {
  const root = privateFixture(t);
  const directory = ensurePrivateRunDirectory(root, "topic");
  const target = path.join(root, "outside.json");
  const file = path.join(directory, "job.status.json");
  fs.writeFileSync(target, "unchanged\n", { mode: 0o600 });
  fs.symlinkSync(target, file);

  assert.throws(
    () => writePrivateRunReceipt(file, receipt()),
    /already exists/,
  );
  assert.equal(fs.readFileSync(target, "utf8"), "unchanged\n");
  assert.deepEqual(tempResidue(directory), []);
});

test("rejects unsafe mode and foreign ownership", (t) => {
  const root = privateFixture(t);
  fs.chmodSync(root, 0o770);
  assert.throws(() => assertPrivateDirectory(root), /unsafe private directory/);
  fs.chmodSync(root, 0o700);

  // Ownership used to be checked by chowning the fixture, which needs root, so on every
  // unprivileged machine the test returned early and the branch was never exercised. Declaring a
  // different trusted owner tests the same rejection without privileges.
  const self = fs.statSync(root);
  assert.throws(
    () => assertPrivateDirectory(root, { trustedUid: self.uid + 1 }),
    /unsafe private directory/,
  );
  assert.throws(
    () => assertPrivateDirectory(root, { trustedGid: self.gid + 1 }),
    /unsafe private directory/,
  );
  assert.equal(assertPrivateDirectory(root), root);
});

test("rejects a named ACL even when mode bits are 0700", (t) => {
  const root = privateFixture(t);
  const result = require("node:child_process").spawnSync(
    "/usr/bin/setfacl",
    ["-m", "u:65534:---", root],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.throws(() => assertPrivateDirectory(root), /extended ACL/);
});

test("fsyncs the file before rename and the directory after rename", (t) => {
  const root = privateFixture(t);
  const directory = ensurePrivateRunDirectory(root, "topic");
  const file = path.join(directory, "ordered.status.json");
  const calls = [];
  const operations = new Proxy(fs, {
    get(target, property) {
      const value = target[property];
      if (typeof value !== "function") return value;
      return (...args) => {
        if (["fsyncSync", "renameSync"].includes(property))
          calls.push(property);
        return value.apply(target, args);
      };
    },
  });

  writePrivateRunReceipt(file, receipt(), { fs: operations });

  assert.deepEqual(calls, ["fsyncSync", "renameSync", "fsyncSync"]);
});

test("removes the temporary file when rename fails", (t) => {
  const root = privateFixture(t);
  const directory = ensurePrivateRunDirectory(root, "topic");
  const file = path.join(directory, "failed.status.json");
  const operations = new Proxy(fs, {
    get(target, property) {
      if (property === "renameSync")
        return () => {
          throw new Error("rename failed");
        };
      const value = target[property];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  assert.throws(
    () => writePrivateRunReceipt(file, receipt(), { fs: operations }),
    /rename failed/,
  );
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(tempResidue(directory), []);
});
