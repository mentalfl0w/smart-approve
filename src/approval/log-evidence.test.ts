import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectCommand } from "./semantic-scope";

const ssh = (body: string) => `ssh -p 2222 ops@host50 '${body}'`;

test("log evidence sums source reads per invocation, regardless of downstream output", () => {
  for (const [body, count] of [
    ["docker logs --tail 15 api; docker logs web -n 15", 30],
    ["docker logs -n 5 web | journalctl --lines=7", 12],
    ["docker logs --tail 50 web | wc -l", 50],
    ["docker ps; journalctl -n 12; journalctl -u web --grep Error -n 10", 22],
    ["journalctl -n 8; journalctl -n 8", 16],
  ] as const) {
    for (const command of [body, ssh(body)]) assert.equal(inspectCommand(command).logLines, count, command);
  }
  assert.equal(inspectCommand(ssh("docker logs --tail 9 web") + "; journalctl -n 4").logLines, 13);
});

test("unknown, unbounded or repeated log reads have no finite bound", () => {
  for (const body of [
    "docker logs web", "docker logs --tail all web", "docker logs --tail 1 -f web",
    "docker logs -n 1 --tail 2 web", "docker logs --tail $n web", "docker logs -n 1 api; journalctl",
    "journalctl -f -n 5", "journalctl --lines=all", "for i in a b; do journalctl -n 2; done",
  ]) {
    for (const command of [body, ssh(body)]) assert.equal(inspectCommand(command).logLines, Infinity, command);
  }
  assert.equal(inspectCommand(`for i in a b; do ${ssh("journalctl -n 1")}; done`).logLines, Infinity);
});

test("log evidence does not grant a scope, suppress critical checks or classify unrelated data", () => {
  const excluded = inspectCommand(ssh("docker logs --tail 9 node"));
  assert.equal(excluded.logLines, 9);
  assert.equal(excluded.scope, undefined);
  assert.equal(excluded.turnReads, undefined);
  assert.ok(inspectCommand(ssh("journalctl -n 1; systemctl reboot")).critical?.requiresUserApproval);
  for (const body of ["docker ps", "docker stats --no-stream logs", "echo docker logs", "echo journalctl", "curl -q -m 12 https://host/"]) {
    for (const command of [body, ssh(body)]) assert.equal(inspectCommand(command).logLines, undefined, command);
  }
});
