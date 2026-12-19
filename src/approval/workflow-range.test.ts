import assert from "node:assert/strict";
import { test } from "node:test";
import { covers, validForms } from "./command-form";
import { inspectCommand } from "./semantic-scope";

const command = "ssh ops@node-a.invalid 'docker logs --tail 50 web | wc -l'";

test("a log count offers a separate session range alongside its 3.1 fixed fingerprint", () => {
  const { form, workflowRange } = inspectCommand(command);
  assert.deepEqual(form, { version: 2, key: "9c22c760f0ace54a5c92433f56f7e98a96af6c05272ff4f72ed837c3c43d9f57" });
  assert.ok(workflowRange);
  assert.equal(workflowRange.target, "web");
  assert.deepEqual(workflowRange.limit, { option: "--tail", max: 50 });
  assert.equal(validForms([workflowRange]), false);
  assert.equal(covers([form], workflowRange), false);
  assert.equal(covers([{ ...workflowRange, workflow: undefined }], workflowRange), false);
  assert.equal(inspectCommand(command.replace("web", "secret-api")).workflowRange?.target, undefined);
});

test("only the parsed line count varies even when the same digits occur in other words", () => {
  const initial = "ssh -p 50 ops50@node50.invalid 'docker logs --tail 50 web50 | wc -l'";
  const range = (input: string) => {
    const { workflowRange } = inspectCommand(input);
    assert.ok(workflowRange, input);
    return workflowRange;
  };
  const grant = range(initial);
  for (const n of [1, 10, 50, 51, 999999]) {
    assert.equal(covers([grant], range(initial.replace("tail 50", "tail " + n))), n <= 50);
  }
  for (const part of ["-p 50", "ops50", "node50", "web50"]) {
    assert.equal(covers([grant], range(initial.replace(part, part.replace("50", "10")))), false, part);
  }
});

test("only a single literal SSH pipeline with the canonical log count syntax offers a range", () => {
  for (const other of [
    ...["0", "01", "-1", "1.5", "1000000", "all", "$n", "10 --tail 50"].map(n => command.replace("50", n)),
    command.replace("--tail", "-n"), command.replace("--tail 50 web", "web --tail 50"),
    command.replace("wc -l", "wc -c"), command.replace(" | ", "; "), command.replace(" | ", " && "),
    command.replace("wc -l", "wc -l out"), command.replace("wc -l", "wc -l | cat"),
    command.replace("web", "web*"), command.replaceAll("'", '"'), command + " > out",
    command + "; pwd", " " + command, command + " ", "docker logs --tail 50 web | wc -l",
  ]) assert.equal(inspectCommand(other).workflowRange, undefined, other);
  assert.equal(inspectCommand(command.replace("ops@node-a.invalid", '"$HOST"')).reason, "unresolved-ssh");
  assert.equal(inspectCommand(command + "; pwd").reason, "syntax");
  assert.ok(inspectCommand(command + "; systemctl reboot").critical?.requiresUserApproval);
});

test("launcher names are data only in the verified container slot", () => {
  for (const name of ["node", "python", "php", "timeout"]) {
    const input = command.replace("web", name);
    const range = inspectCommand(input).workflowRange;
    assert.ok(range, name);
    assert.equal(range.target, name);
    assert.ok(covers([range], inspectCommand(input.replace("50", "10")).workflowRange!));
    assert.ok(!covers([range], inspectCommand(command).workflowRange!));
    for (const other of [
      input.replace("docker", name + " docker"),
      input.replace("docker", "timeout 5 docker"),
      input.replace(" | wc -l", ""), input.replace("wc -l", "wc -c"),
      input.replace(" | ", "; "), input.replace("wc -l", "wc -l | cat"),
      input + "; pwd", input.replace("logs", "exec"),
    ]) assert.equal(inspectCommand(other).scope, undefined, other);
  }
});
