#!/usr/bin/env node
"use strict";

const { writePrivateRunReceipt } = require("../lib/private-run-receipt");

function parseArguments(args) {
  const values = {};
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    if (
      !["--file", "--exit-code", "--signal"].includes(name) ||
      index + 1 >= args.length
    ) {
      throw new Error(
        "usage: write-agent-status --file PATH --exit-code CODE --signal SIGNAL",
      );
    }
    if (Object.prototype.hasOwnProperty.call(values, name))
      throw new Error(`duplicate argument: ${name}`);
    values[name] = args[index + 1];
  }
  if (
    !Object.prototype.hasOwnProperty.call(values, "--file") ||
    !Object.prototype.hasOwnProperty.call(values, "--exit-code") ||
    !Object.prototype.hasOwnProperty.call(values, "--signal")
  ) {
    throw new Error("missing required status argument");
  }
  if (!/^\d{1,3}$/.test(values["--exit-code"]))
    throw new Error("invalid status exit code");
  return {
    file: values["--file"],
    exitCode: Number(values["--exit-code"]),
    signal: values["--signal"],
  };
}

try {
  process.umask(0o077);
  const parsed = parseArguments(process.argv.slice(2));
  writePrivateRunReceipt(parsed.file, {
    finishedAt: new Date().toISOString(),
    exitCode: parsed.exitCode,
    signal: parsed.signal,
  });
} catch (error) {
  process.stderr.write(`agent status write failed: ${error.message}\n`);
  process.exitCode = 74;
}
