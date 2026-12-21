import assert from "node:assert/strict";
import { test } from "node:test";
import { getI18n } from "../i18n";
import { covers, describeForms, validForms } from "./command-form";
import { inspectCommand } from "./semantic-scope";

const connection = "ssh -p 2222 ops@node-a.invalid";
const steps = ["docker ps", "journalctl -n 50", "docker logs --tail 20 api", "docker stats --no-stream web"];
const ssh = (source: string) => `${connection} '${source}'`;
const input = ssh(steps.join("; "));

function group(command: string) {
  const { turnReads } = inspectCommand(command);
  assert.ok(turnReads, command);
  return turnReads;
}

test("literal SSH reads offer a separate, non-persistent form with explicit targets and bounds", () => {
  const { form, workflowRange } = inspectCommand(input);
  const grant = group(input);
  assert.ok(form && validForms([form]));
  assert.equal(workflowRange, undefined);
  assert.equal(grant.workflow, "ssh-reads-v1");
  assert.equal(validForms([grant]), false);
  assert.equal(validForms([{ ...form, reads: grant.reads }]), false);
  assert.equal(covers([form], grant), false);
  assert.deepEqual(grant.reads, steps.map(step => group(ssh(step)).reads[0]));
  const t = {
    ...getI18n("en"),
    turnReadsForm: (reads: string[], timeout?: number) => JSON.stringify({ reads, timeout }),
  };
  const description = JSON.parse(describeForms(t, [{ ...grant, hostTimeout: 30 }]));
  assert.equal(description.timeout, 30);
  assert.equal(description.reads[0], steps[0]);
  assert.match(description.reads[1], /journalctl.*--lines.*50/);
  assert.match(description.reads[2], /docker logs.*api.*--tail.*20/);
  assert.equal(description.reads[3], steps[3]);
});

test("read keys bind fixed arguments and the full connection while group keys bind order and maxima", () => {
  const grant = group(input);
  const smaller = group(ssh("journalctl --lines=10; docker logs api -n 5"));
  for (const [i, read] of smaller.reads.entries()) assert.ok(covers([grant.reads[i + 1]], read));
  for (const changed of [
    input.replace("50", "49"), input.replace("20 api", "19 api"),
    input.replace("api", "web"), input.replace("web", "api"), ssh(steps.slice().reverse().join("; ")),
  ]) assert.notEqual(group(changed).key, grant.key);
  for (const part of ["2222", "ops", "node-a"]) {
    const changed = group(input.replace(part, part + "1"));
    changed.reads.forEach((read, i) => assert.notEqual(read.key, grant.reads[i].key));
  }
  assert.equal(group("ssh -l ops -p2222 node-a.invalid 'docker ps'").reads.length, 1);
});

test("only unique, bounded literal reads joined by exactly semicolon and space qualify", () => {
  for (const source of [
    "docker ps; docker ps", "journalctl -n 50; journalctl --lines=20", "docker logs api -n 5; docker logs --tail 6 api",
    "docker ps;pwd", "docker ps;journalctl -n 1", "docker ps;  journalctl -n 1", "docker ps; ", " docker ps", "docker ps ",
    "docker ps && journalctl -n 1", "docker ps || journalctl -n 1", "docker ps\njournalctl -n 1",
    "docker logs --tail 50 web | wc -l", "docker ps; cd subdir", "for i in a b; do docker ps; done",
    "sudo docker ps", "docker ps > out", "docker logs -n 1 $name", "docker ps; docker logs web",
    "docker logs -n 1 secret-api", "docker stats --no-stream sk-abc", "docker stats --no-stream " + "a".repeat(64),
    "docker stats --no-stream web api", "docker stats web", "docker ps -a", "journalctl -u web --grep foo -n 1",
    "journalctl -n 0", "journalctl -n 1000000", "docker logs -n all api", "curl -q -m 2 https://node-a.invalid/",
  ]) assert.equal(inspectCommand(ssh(source)).turnReads, undefined, source);
  for (const other of [
    "docker ps", "ssh host docker ps", 'ssh host "docker ps"', "ssh $host 'docker ps'", "ssh -o Foo=bar host 'docker ps'",
    "ssh host 'bash -s' <<'EOF'\ndocker ps\nEOF", " " + input, input + " ", input + "; pwd", input + " > out",
  ]) assert.equal(inspectCommand(other).turnReads, undefined, other);
  const many = Array.from({ length: 65 }, (_, i) => "docker logs -n 5 api" + i);
  assert.equal(group(ssh(many.slice(0, 64).join("; "))).reads.length, 64);
  assert.equal(inspectCommand(ssh(many.join("; "))).turnReads, undefined);
});

test("log previews bind the whole pipeline and both limits without retaining the search term", () => {
  const source = "docker logs --tail 50 web | grep -i Slow42 | head -n 20";
  const saved = group(ssh(source));
  assert.equal(saved.reads.length, 1);
  assert.ok(!JSON.stringify(saved).includes("Slow42"));
  assert.ok(!validForms([saved]) && !validForms([saved.reads[0]]));
  for (const lang of ["en", "zh"] as const) {
    const text = describeForms(getI18n(lang), [saved]);
    for (const part of ["web", "1–50", "grep -i", "head", "1–20"]) assert.ok(text.includes(part), text);
    assert.ok(!text.includes("Slow42"));
  }
  const hit = (payload: string) => covers(saved.reads, group(ssh(payload)).reads[0]);
  assert.ok(hit(source.replace("50", "20").replace("n 20", "n 5")));
  for (const changed of [source.replace("50", "51"), source.replace("20", "21"),
    source.replace("Slow42", "Slow43"), source.replace("web", "api"), source.replace("head", "tail"),
    source.replace("-n 20", "-20"), source.replace("grep -i Slow42 | ", ""), source.split(" | ")[0]]) {
    assert.ok(!hit(changed), changed);
  }
  const raw = group(ssh(source.split(" | ")[0]));
  assert.ok(!covers(raw.reads, saved.reads[0]));
  assert.notEqual(group(ssh(source.replace("20", "19"))).key, saved.key);
});

test("only closed log pipelines are eligible for a turn grant", () => {
  const src = "journalctl -n 50";
  const preview = src + " | head -20";
  for (const command of [preview + "; " + src, preview + "; " + preview.replace("head", "tail"),
    preview + " | cat", preview + " extra", preview + " > out", "docker ps | head -20", "!" + preview,
    ...["head -0", "head -01", "tail -f", "head -n 1000000", "tail -n +5", "head -c 1", "head -n $n",
      "grep -i a.* | head -1", "grep -i -f | tail -2", "grep -i key file | head -1",
      "grep -i foo | grep -i bar | head -1"].map(filter => src + " | " + filter),
    ...[" && ", " || ", " |& ", " |  ", "; "].map(op => preview.replace(" | ", op))]) {
    assert.equal(inspectCommand(ssh(command)).turnReads, undefined, command);
  }
});
