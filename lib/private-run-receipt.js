"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

// The receipt must be unreadable and untamperable by anyone other than the account that runs the
// bot. That account is root in this deployment, but pinning the literal 0 stated a deployment fact
// as a security requirement: run the bot under a service account and every receipt is rejected as
// "unsafe", while the actual property (owned by us, 0700/0600, no extended ACL) still held. The
// owner is therefore whoever we are, overridable only for tests that need a foreign identity.
function trustedOwner(options = {}) {
  const uid = Number.isInteger(options.trustedUid)
    ? options.trustedUid
    : typeof process.getuid === "function"
      ? process.getuid()
      : 0;
  const gid = Number.isInteger(options.trustedGid)
    ? options.trustedGid
    : typeof process.getgid === "function"
      ? process.getgid()
      : 0;
  return { uid, gid };
}

function modeBits(metadata) {
  return metadata.mode & 0o777;
}

function defaultAclReader(target) {
  const result = spawnSync("/usr/bin/getfacl", ["-cp", "--", target], {
    encoding: "utf8",
    maxBuffer: 64 * 1024,
    timeout: 5000,
  });
  if (result.error)
    throw new Error(`cannot inspect ACL: ${result.error.message}`);
  if (result.status !== 0) throw new Error("cannot inspect ACL");
  return result.stdout;
}

function assertNoExtendedAcl(target, options = {}) {
  const readAcl = options.readAcl || defaultAclReader;
  const acl = String(readAcl(target));
  for (const line of acl.split(/\r?\n/)) {
    if (
      line.startsWith("default:") ||
      line.startsWith("mask::") ||
      /^user:[^:]+:/.test(line) ||
      /^group:[^:]+:/.test(line)
    ) {
      throw new Error("extended ACL is not allowed");
    }
  }
}

function assertPrivateDirectory(directory, options = {}) {
  if (!path.isAbsolute(directory))
    throw new Error("private directory must be absolute");
  const operations = options.fs || fs;
  const owner = trustedOwner(options);
  const metadata = operations.lstatSync(directory);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    metadata.uid !== owner.uid ||
    metadata.gid !== owner.gid ||
    modeBits(metadata) !== PRIVATE_DIRECTORY_MODE
  ) {
    throw new Error("unsafe private directory metadata");
  }
  assertNoExtendedAcl(directory, options);
  return directory;
}

function safeChildName(value) {
  const name = String(value || "");
  if (
    !name ||
    name === "." ||
    name === ".." ||
    path.basename(name) !== name ||
    !/^[A-Za-z0-9_.-]{1,180}$/.test(name)
  ) {
    throw new Error("invalid private directory child name");
  }
  return name;
}

function ensurePrivateRunDirectory(runsRoot, topicName, options = {}) {
  const operations = options.fs || fs;
  assertPrivateDirectory(runsRoot, options);
  const directory = path.join(runsRoot, safeChildName(topicName));
  try {
    operations.mkdirSync(directory, { mode: PRIVATE_DIRECTORY_MODE });
  } catch (error) {
    if (!error || error.code !== "EEXIST") throw error;
  }
  return assertPrivateDirectory(directory, options);
}

function validateReceipt(receipt) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    throw new Error("invalid status receipt");
  }
  const keys = Object.keys(receipt).sort();
  if (keys.join("\0") !== ["exitCode", "finishedAt", "signal"].join("\0")) {
    throw new Error("invalid status receipt fields");
  }
  const finishedAtMs =
    typeof receipt.finishedAt === "string"
      ? Date.parse(receipt.finishedAt)
      : Number.NaN;
  if (
    typeof receipt.finishedAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(receipt.finishedAt) ||
    !Number.isFinite(finishedAtMs) ||
    new Date(finishedAtMs).toISOString() !== receipt.finishedAt
  ) {
    throw new Error("invalid status timestamp");
  }
  if (
    !Number.isInteger(receipt.exitCode) ||
    receipt.exitCode < 0 ||
    receipt.exitCode > 255
  ) {
    throw new Error("invalid status exit code");
  }
  if (
    typeof receipt.signal !== "string" ||
    !/^[A-Z0-9]{0,16}$/.test(receipt.signal)
  ) {
    throw new Error("invalid status signal");
  }
  if (receipt.exitCode === 0 && receipt.signal !== "") {
    throw new Error("successful status cannot carry a signal");
  }
  return {
    finishedAt: receipt.finishedAt,
    exitCode: receipt.exitCode,
    signal: receipt.signal,
  };
}

function assertReceiptPath(file, options = {}) {
  if (!path.isAbsolute(file)) throw new Error("status file must be absolute");
  const name = path.basename(file);
  if (
    name !== path.relative(path.dirname(file), file) ||
    !/^[A-Za-z0-9_.-]{1,220}\.status\.json$/.test(name)
  ) {
    throw new Error("invalid status file name");
  }
  assertPrivateDirectory(path.dirname(file), options);
}

function assertDestinationAbsent(file, operations) {
  try {
    operations.lstatSync(file);
  } catch (error) {
    if (error && error.code === "ENOENT") return;
    throw error;
  }
  throw new Error("status file already exists");
}

function assertPrivateReceiptFile(file, options = {}) {
  const operations = options.fs || fs;
  const owner = trustedOwner(options);
  const metadata = operations.lstatSync(file);
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.nlink !== 1 ||
    metadata.uid !== owner.uid ||
    metadata.gid !== owner.gid ||
    modeBits(metadata) !== PRIVATE_FILE_MODE
  ) {
    throw new Error("unsafe status file metadata");
  }
  assertNoExtendedAcl(file, options);
}

function openExclusiveTemporaryFile(
  directory,
  basename,
  operations,
  randomBytes,
) {
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    fs.constants.O_NOFOLLOW |
    fs.constants.O_CLOEXEC;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const suffix = randomBytes(8).toString("hex");
    const temporary = path.join(
      directory,
      `.${basename}.${process.pid}.${suffix}.tmp`,
    );
    try {
      const fd = operations.openSync(temporary, flags, PRIVATE_FILE_MODE);
      return { fd, temporary };
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
    }
  }
  throw new Error("cannot allocate unique status temporary file");
}

function writePrivateRunReceipt(file, receipt, options = {}) {
  const operations = options.fs || fs;
  const owner = trustedOwner(options);
  const randomBytes = options.randomBytes || crypto.randomBytes;
  const value = validateReceipt(receipt);
  assertReceiptPath(file, options);
  assertDestinationAbsent(file, operations);

  const directory = path.dirname(file);
  const basename = path.basename(file);
  const text = `${JSON.stringify(value)}\n`;
  const previousUmask = process.umask(0o077);
  let fd = null;
  let temporary = "";
  let renamed = false;
  try {
    ({ fd, temporary } = openExclusiveTemporaryFile(
      directory,
      basename,
      operations,
      randomBytes,
    ));
    operations.writeFileSync(fd, text, "utf8");
    operations.fchmodSync(fd, PRIVATE_FILE_MODE);
    const temporaryMetadata = operations.fstatSync(fd);
    if (
      !temporaryMetadata.isFile() ||
      temporaryMetadata.nlink !== 1 ||
      temporaryMetadata.uid !== owner.uid ||
      temporaryMetadata.gid !== owner.gid ||
      modeBits(temporaryMetadata) !== PRIVATE_FILE_MODE
    ) {
      throw new Error("unsafe temporary status file metadata");
    }
    operations.fsyncSync(fd);
    operations.closeSync(fd);
    fd = null;

    assertDestinationAbsent(file, operations);
    operations.renameSync(temporary, file);
    renamed = true;
    temporary = "";
    assertPrivateReceiptFile(file, options);

    const directoryFd = operations.openSync(
      directory,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_CLOEXEC,
    );
    try {
      operations.fsyncSync(directoryFd);
    } finally {
      operations.closeSync(directoryFd);
    }
  } catch (error) {
    if (renamed) {
      try {
        operations.unlinkSync(file);
        const directoryFd = operations.openSync(
          directory,
          fs.constants.O_RDONLY |
            fs.constants.O_DIRECTORY |
            fs.constants.O_CLOEXEC,
        );
        try {
          operations.fsyncSync(directoryFd);
        } finally {
          operations.closeSync(directoryFd);
        }
      } catch {}
    }
    throw error;
  } finally {
    process.umask(previousUmask);
    if (fd !== null) {
      try {
        operations.closeSync(fd);
      } catch {}
    }
    if (temporary) {
      try {
        operations.unlinkSync(temporary);
      } catch {}
    }
  }
}

module.exports = {
  assertPrivateDirectory,
  assertPrivateReceiptFile,
  ensurePrivateRunDirectory,
  validateReceipt,
  writePrivateRunReceipt,
};
